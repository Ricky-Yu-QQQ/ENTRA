import { batch, createMemo, createSignal, onCleanup } from "solid-js";
import {
  A2uiSurfaceSchema,
  ApprovalSchema,
  TraceMetricsSchema,
  TraceStepSchema,
  type A2uiSurface,
  type Agent,
  type Approval,
  type Conversation,
  type Message,
  type ProviderProfile,
  type TaskEvent,
  type TraceMetrics,
  type TraceStep,
} from "@entra/contracts";
import { createStore, reconcile } from "solid-js/store";
import { api, followJournal, type Cursor } from "./api";
import { read, save } from "./preferences";

export type LiveRun = {
  id: string;
  content: string;
  steps: TraceStep[];
  surfaces: A2uiSurface[];
  metrics?: TraceMetrics;
};
export function createWorkspace(scope: string) {
  const [agents, setAgents] = createSignal<Agent[]>([]);
  const [providers, setProviders] = createSignal<ProviderProfile[]>([]);
  const [chats, setChats] = createSignal<Conversation[]>([]);
  const [id, setId] = createSignal(read(`${scope}.conversation`) || "");
  const [historyState, setHistoryState] = createStore<{ messages: Message[] }>({ messages: [] });
  const messages = () => historyState.messages;
  const setMessages = (items: Message[]) => setHistoryState("messages", reconcile(items));
  const [live, setLive] = createSignal<Record<string, LiveRun>>({});
  const [approvals, setApprovals] = createSignal<Record<string, Approval>>({});
  const [error, setError] = createSignal("");
  const [online, setOnline] = createSignal(false);
  const [loaded, setLoaded] = createSignal(false);
  const [revision, setRevision] = createSignal(0);
  const [sending, setSending] = createSignal(false);
  const [draft, setDraft] = createSignal("");
  const [draftAgent, setDraftAgent] = createSignal("");
  const chat = createMemo(() => chats().find((row) => row.id === id()));
  const agent = createMemo(
    () => agents().find((row) => row.id === (chat()?.agentId || draftAgent())) || agents()[0],
  );
  const run = createMemo(() => live()[id()]);
  const running = createMemo(() => !!(run() || chat()?.activeRunId));
  let historyRequest = 0,
    indexRequest = 0,
    disposed = false;
  let stopJournal: (() => void) | undefined;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  const report = (e: unknown) => {
    if (!disposed) setError(e instanceof Error ? e.message : String(e));
  };
  const draftKey = () => `${scope}.draft.${id() || `new.${agent()?.id || ""}`}`;
  function writeDraft(value: string) {
    setDraft(value);
    save(draftKey(), value || null);
  }
  async function history() {
    const current = id(),
      request = ++historyRequest;
    if (!current) {
      setMessages([]);
      return;
    }
    const result = await api<{ messages: Message[] }>(`conversations/${encodeURIComponent(current)}/messages`);
    if (!disposed && request === historyRequest && current === id()) setMessages(result.messages);
  }
  function select(value: string, forAgent?: string) {
    batch(() => {
      setId(value);
      if (forAgent) setDraftAgent(forAgent);
      setMessages([]);
      setDraft(read(draftKey()) || "");
    });
    save(`${scope}.conversation`, value || null);
    void history().catch(report);
  }
  async function refresh(withCursor = false) {
    const request = ++indexRequest;
    const [c, a, p] = await Promise.all([
      api<{ conversations: Conversation[]; maxSeq?: number; journalGeneration?: string }>(
        withCursor ? "conversations?cursor=1" : "conversations",
      ),
      api<{ agents: Agent[] }>("agents"),
      api<{ providers: ProviderProfile[] }>("providers"),
    ]);
    if (disposed || request !== indexRequest) return;
    batch(() => {
      setAgents(a.agents);
      setProviders(p.providers);
      setChats(c.conversations);
    });
    return c;
  }
  function queueRefresh() {
    if (refreshTimer) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined;
      void Promise.all([refresh(), history()]).catch(report);
      setRevision((v) => v + 1);
    }, 50);
  }
  function apply(event: TaskEvent, replay: boolean) {
    const { type, payload, conversationId, runId } = event;
    if (type === "approval_requested" || type === "human_interrupt" || type === "approval_resolved") {
      const parsed = ApprovalSchema.safeParse(payload.approval);
      if (parsed.success)
        setApprovals((previous) => {
          const next = { ...previous };
          if (parsed.data.status === "pending") next[parsed.data.id] = parsed.data;
          else delete next[parsed.data.id];
          return next;
        });
    }
    if (!replay && ["task_updated", "outcome_updated", "routine_updated", "skill_updated"].includes(type))
      queueRefresh();
    if (!conversationId || !runId) return;
    if (type === "run_finished" || type === "run_failed" || type === "run_cancelled") {
      setLive((previous) => {
        if (previous[conversationId]?.id !== runId) return previous;
        const next = { ...previous };
        delete next[conversationId];
        return next;
      });
      if (!replay) {
        if (type === "run_failed" && conversationId === id()) report(payload.error || "运行失败");
        queueRefresh();
      }
      return;
    }
    if (type === "run_started" && !replay) queueRefresh();
    const current = live()[conversationId];
    if (type !== "run_started" && current?.id !== runId) return;
    const next: LiveRun =
      current?.id === runId ? { ...current } : { id: runId, content: "", steps: [], surfaces: [] };
    switch (type) {
      case "run_started":
        break;
      case "message_delta":
        if (typeof payload.delta === "string") next.content += payload.delta;
        break;
      case "trace_metrics": {
        const m = TraceMetricsSchema.safeParse(payload.metrics);
        if (m.success) next.metrics = m.data;
        break;
      }
      case "tool_call":
      case "tool_update":
      case "plan_updated": {
        const steps = new Map(next.steps.map((s) => [s.id, s]));
        for (const item of Array.isArray(payload.traceSteps) ? payload.traceSteps : [payload.step]) {
          const step = TraceStepSchema.safeParse(item);
          if (step.success) steps.set(step.data.id, step.data);
        }
        next.steps = [...steps.values()];
        break;
      }
      case "a2ui_surface": {
        if (payload.deleted) next.surfaces = next.surfaces.filter((s) => s.surfaceId !== payload.surfaceId);
        else {
          const s = A2uiSurfaceSchema.safeParse(payload.surface);
          if (s.success)
            next.surfaces = [...next.surfaces.filter((x) => x.surfaceId !== s.data.surfaceId), s.data];
        }
        break;
      }
      default:
        return;
    }
    setLive((previous) => ({ ...previous, [conversationId]: next }));
  }
  async function start() {
    const snapshot = await refresh(true);
    if (disposed || !snapshot) return;
    let cursor: Cursor | undefined;
    if (typeof snapshot.maxSeq === "number" && snapshot.journalGeneration) {
      cursor = { lastSeq: snapshot.maxSeq, journalGeneration: snapshot.journalGeneration };
      // Rebuild only unfinished replies. All writes after the snapshot are replayed by the journal.
      await Promise.all(
        snapshot.conversations.map(async (c) => {
          if (!c.activeRunId) return;
          const { run } = await api<{ run: { taskId: string } }>(
            `runs/${encodeURIComponent(c.activeRunId)}/trace`,
          );
          const { events } = await api<{ events: TaskEvent[] }>(`tasks/${encodeURIComponent(run.taskId)}/events`);
          if (!disposed)
            for (const event of events)
              if (event.runId === c.activeRunId && event.seq <= cursor!.lastSeq) apply(event, true);
        }),
      );
    }
    if (disposed) return;
    select(chats().some((c) => c.id === id()) ? id() : chats()[0]?.id || "");
    setLoaded(true);
    stopJournal = followJournal(
      {
        event: apply,
        synced: queueRefresh,
        status: setOnline,
        reset() {
          batch(() => {
            setLive({});
            setApprovals({});
          });
          queueRefresh();
        },
      },
      cursor,
    );
  }
  async function create(agentId: string, title: string, open = true) {
    const { conversation } = await api<{ conversation: Conversation }>("conversations", "POST", {
      agentId,
      title,
    });
    setChats((rows) => [conversation, ...rows.filter((c) => c.id !== conversation.id)]);
    if (open) select(conversation.id);
    return conversation.id;
  }
  async function send() {
    const text = draft().trim(),
      author = agent();
    if (!text || !author || running() || sending()) return;
    setSending(true);
    setError("");
    let target = id();
    const originalKey = draftKey(),
      originalDraft = draft();
    try {
      if (!target) {
        target = await create(author.id, text.slice(0, 48), false);
        const currentDraft = read(originalKey) ?? originalDraft;
        save(`${scope}.draft.${target}`, currentDraft);
        if (!id() && draftKey() === originalKey) select(target);
        save(originalKey, null);
      }
      await api(`conversations/${encodeURIComponent(target)}/prompt`, "POST", { content: text });
      const key = `${scope}.draft.${target}`;
      if (id() === target && draft() === originalDraft) writeDraft("");
      else if (read(key) === originalDraft) save(key, null);
      await Promise.all([refresh(), history()]);
    } catch (e) {
      report(e);
    } finally {
      setSending(false);
    }
  }
  async function cancel() {
    await api(`conversations/${encodeURIComponent(id())}/cancel`, "POST");
    await refresh();
  }
  onCleanup(() => {
    disposed = true;
    stopJournal?.();
    clearTimeout(refreshTimer);
  });
  return {
    agents,
    providers,
    chats,
    id,
    chat,
    agent,
    messages,
    run,
    running,
    approvals,
    draft,
    writeDraft,
    sending,
    online,
    loaded,
    error,
    setError,
    report,
    select,
    create,
    send,
    cancel,
    refresh,
    history,
    start,
    revision,
    changed: () => setRevision((v) => v + 1),
  };
}
export type Workspace = ReturnType<typeof createWorkspace>;
