import { For, Show, createEffect, createMemo, createResource, createSignal, on, onCleanup, type JSX } from "solid-js";
import {
  ArrowUp,
  Check,
  ChevronDown,
  CircleDot,
  Copy,
  CalendarClock,
  ChevronRight,
  FileText,
  LoaderCircle,
  Plus,
  Square,
  Waypoints,
} from "./icons";
import { Markdown } from "./markdown";
import { ArtifactPreview } from "./artifact-preview";
import type { ArtifactRef, MemoryItem, Task, Message, TraceMetrics, TraceStep } from "@entra/contracts";
import { api } from "./api";
import { t, stamp } from "./preferences";
import { Avatar, IconButton } from "./ui";
import { ConversationSurface } from "./surface";
import type { Workspace } from "./workspace";

export function Traces(p: { steps?: TraceStep[]; metrics?: TraceMetrics | null }) {
  return (
    <Show when={p.steps?.length || p.metrics}>
      <details class="trace">
        <summary>
          <Waypoints size={13} />
          {t("运行轨迹", "Run trace")}
          <Show when={p.steps?.length}> · {p.steps?.length}</Show>
          <ChevronDown size={12} />
        </summary>
        <For each={p.steps}>
          {(s) => (
            <div class="trace-line">
              <CircleDot size={12} />
              <span>{s.label}</span>
              <small>{s.durationMs} ms</small>
            </div>
          )}
        </For>
        <Show when={p.metrics}>
          {(m) => (
            <small>
              TTFT {m().ttftMs} ms · {m().outputTokensPerSec.toFixed(1)} tok/s · {t("缓存", "Cache")}{" "}
              {(m().cacheHitRate * 100).toFixed(0)}%
            </small>
          )}
        </Show>
      </details>
    </Show>
  );
}
export function Chat(p: {
  w: Workspace;
  active: boolean;
  identity: JSX.Element;
  go(section: "memory" | "tasks", recordId?: string): void;
  chatStarted(id: string): void;
  branch(messageId: string): void;
}) {
  const w = p.w;
  const [related] = createResource(
    () => w.id() && w.agent() && ([w.id(), w.agent()!.id, w.revision()] as const),
    async ([chatId, agentId]) => {
      try {
        const query = `?agentId=${encodeURIComponent(agentId)}`;
        const [memories, tasks] = await Promise.all([
          api<{ memories: MemoryItem[] }>("memories" + query),
          api<{ tasks: Task[] }>("tasks" + query),
        ]);
        return {
          chatId,
          memories: memories.memories,
          tasks: tasks.tasks.filter((task) => task.conversationId === chatId),
        };
      } catch (error) {
        w.report(error);
        return { chatId, memories: [], tasks: [] };
      }
    },
  );
  const annotations = createMemo(() => {
    const data = related(),
      messages = w.messages();
    const memories = new Map<string, Set<string>>(),
      tasks = new Map<string, Task[]>();
    if (data?.chatId === w.id()) {
      for (const m of data.memories)
        for (const source of m.sources) {
          if (!source.messageId) continue;
          const ids = memories.get(source.messageId) || new Set<string>();
          ids.add(m.id);
          memories.set(source.messageId, ids);
        }
      // Prompt runs create their own task. Show separately scheduled work on its nearest message.
      for (const task of data.tasks) {
        if (
          messages.some(
            (m) => m.role === "user" && m.content === task.description && m.createdAt === task.createdAt,
          )
        )
          continue;
        const after = messages.findLast((m) => m.createdAt <= task.createdAt);
        if (after) tasks.set(after.id, [...(tasks.get(after.id) || []), task]);
      }
    }
    return { memories, tasks };
  });
  let scroll!: HTMLDivElement, feed!: HTMLDivElement, editor!: HTMLTextAreaElement, picker!: HTMLInputElement;
  let follow = true,
    lastId = "",
    lastOffset = 0,
    composing = false;
  const [artifact, setArtifact] = createSignal<ArtifactRef>();
  createEffect(on(() => [w.id(), p.active], () => setArtifact(undefined), { defer: true }));
  const [copied, setCopied] = createSignal("");
  async function copy(message: Message) {
    try {
      await navigator.clipboard.writeText(message.content);
      setCopied(message.id);
    } catch (e) {
      w.report(e);
    }
  }
  async function attach(file?: File) {
    if (!file) return;
    try {
      if (file.size > 256 * 1024)
        throw Error(t("请选择 256 KB 以内的文本文件", "Choose a text file up to 256 KB"));
      const text = await file.text();
      if (text.includes("\0")) throw Error(t("只支持文本文件", "Choose a text file"));
      w.writeDraft([w.draft(), `${file.name}\n\n${text}`].filter(Boolean).join("\n\n"));
      editor.focus();
    } catch (e) {
      w.report(e);
    } finally {
      picker.value = "";
    }
  }
  createEffect(
    on(
      () => [p.active, w.id(), w.messages(), w.run()?.content] as const,
      ([active], previous) => {
        if (lastId !== w.id()) {
          lastId = w.id();
          follow = true;
          lastOffset = 0;
        }
        if (!active || (!follow && previous?.[0])) return;
        const frame = requestAnimationFrame(() => {
          if (p.active) scroll.scrollTop = follow ? scroll.scrollHeight : lastOffset;
        });
        onCleanup(() => cancelAnimationFrame(frame));
      },
    ),
  );
  createEffect(() => {
    w.draft();
    if (editor && p.active) {
      editor.style.height = "auto";
      editor.style.height = `${Math.min(editor.scrollHeight, 144)}px`;
    }
  });
  createEffect(() => {
    const observer = new ResizeObserver(() => {
      if (p.active && follow) scroll.scrollTop = scroll.scrollHeight;
    });
    observer.observe(feed);
    onCleanup(() => observer.disconnect());
  });
  return (
    <main class="chat-main">
      <div class="chat-identity-bar">{p.identity}</div>
      <div
        ref={scroll}
        class="transcript"
        onScroll={() => {
          if (!p.active) return;
          lastOffset = scroll.scrollTop;
          follow = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 70;
        }}
      >
        <div ref={feed} class="feed">
          <Show
            when={w.messages().length || w.running()}
            fallback={
              <div class="chat-empty">
                <Avatar agent={w.agent()} gaze={p.active ? "nearby" : undefined} />
                <h2>{w.agent()?.name || "ENTRA"}</h2>
                <p>{w.agent()?.description || t("从一条消息开始对话", "Start with a message")}</p>
              </div>
            }
          >
            <For each={w.messages()}>
              {(m, i) => (
                <div class={`turn ${m.role}`}>
                  <Show
                    when={
                      i() > 0 &&
                      new Date(m.createdAt).toDateString() !==
                        new Date(w.messages()[i() - 1].createdAt).toDateString()
                    }
                  >
                    <div class="day">
                      {new Date(m.createdAt).toLocaleDateString(undefined, { month: "long", day: "numeric" })} ·{" "}
                      {stamp(m.createdAt)}
                    </div>
                  </Show>
                  <Show when={m.content}>
                    <div class="bubble" title={stamp(m.createdAt)}>
                      {m.role === "assistant" ? <Markdown text={m.content} report={w.report} /> : m.content}
                    </div>
                    <button
                      class="copy"
                      title={t("复制消息", "Copy message")}
                      aria-label={t("复制消息", "Copy message")}
                      onClick={() => void copy(m)}
                    >
                      {copied() === m.id ? <Check size={12} /> : <Copy size={12} />}
                    </button>
                    <Show when={!w.threadFor(w.id())?.archivedAt && w.threadFor(w.id())?.kind !== "channel"}>
                      <IconButton class="message-branch copy" icon={Waypoints} label={t("从这条消息分支", "Branch from message")}
                        onClick={() => p.branch(m.id)} />
                    </Show>
                  </Show>
                  <Show when={annotations().memories.get(m.id)}>
                    {(ids) => (
                      <button class="memory-note" onClick={() => p.go("memory", ids().size === 1 ? ids().values().next().value : undefined)}>
                        {t("记忆", "Memory")} · {t("已保存", "Saved")} {ids().size} {t("条", "")}
                        <ChevronRight size={12} />
                      </button>
                    )}
                  </Show>
                  <For each={annotations().tasks.get(m.id)}>
                    {(task) => (
                      <button class="task-note" onClick={() => p.go("tasks", task.id)}>
                        <span class="task-symbol">
                          <CalendarClock size={17} />
                        </span>
                        <span>
                          <small>{t("关联任务", "Linked task")}</small>
                          <strong>{task.title}</strong>
                        </span>
                        <ChevronRight size={14} />
                        <span class="task-status">
                          {task.status === "COMPLETED" ? t("已完成", "Completed") : task.status}
                        </span>
                      </button>
                    )}
                  </For>
                  <Traces steps={m.traceSteps} metrics={m.traceMetrics} />
                  <For each={m.artifacts}>
                    {(a) => (
                      <button class="artifact" onClick={() => setArtifact(a)}>
                        <FileText size={15} />
                        {a.name}
                      </button>
                    )}
                  </For>
                  <For each={m.a2uiSurfaces}>
                    {(s) => (
                      <ConversationSurface
                        value={s}
                        conversationId={m.conversationId}
                        messageId={m.id}
                        runId={m.runId}
                        updated={() => void w.history().catch(w.report)}
                      />
                    )}
                  </For>
                </div>
              )}
            </For>
            <Show when={w.run()}>
              {(r) => (
                <div class="turn assistant">
                  <Show
                    when={r().content}
                    fallback={
                      <span class="activity">
                        <LoaderCircle size={14} />
                        {t("运行中", "Running")}
                      </span>
                    }
                  >
                    <div class="bubble streaming">{r().content}</div>
                  </Show>
                  <Traces steps={r().steps} metrics={r().metrics} />
                  <For each={r().surfaces}>
                    {(s) => (
                      <ConversationSurface
                        value={s}
                        runId={r().id}
                        conversationId={w.id()}
                        updated={() => void w.history().catch(w.report)}
                      />
                    )}
                  </For>
                </div>
              )}
            </Show>
            <For each={Object.values(w.approvals()).filter((a) => a.conversationId === w.id())}>
              {(a) => (
                <div class="surface">
                  <strong>
                    {t("需要批准", "Approval required")} · {a.toolName}
                  </strong>
                  <p>{a.summary}</p>
                  <code>{a.commandOrArgs}</code>
                  <div class="actions">
                    {[true, false].map((approved) => (
                      <button
                        onClick={async (e) => {
                          const button = e.currentTarget;
                          button.disabled = true;
                          try {
                            await api(`approvals/${encodeURIComponent(a.id)}/resolve`, "POST", { approved });
                          } catch (err) {
                            w.report(err);
                          } finally {
                            button.disabled = false;
                          }
                        }}
                      >
                        {approved ? t("批准", "Approve") : t("拒绝", "Reject")}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </For>
          </Show>
        </div>
      </div>
      <Show when={!w.threadFor(w.id())?.archivedAt && w.threadFor(w.id())?.kind !== "channel"} fallback={
        <p class="thread-readonly muted">
          {w.threadFor(w.id())?.archivedAt ? t("恢复线程后可以继续发消息。", "Reopen the thread to continue.")
            : t("在群聊页面发送消息。", "Send messages from the channel.")}
        </p>
      }>
      <form
        class="composer"
        onSubmit={(e) => {
          e.preventDefault();
          follow = true;
          void w.send(p.chatStarted);
        }}
      >
        <input
          class="file-input"
          ref={picker}
          type="file"
          accept="text/*,.md,.csv,.json,.yaml,.yml,.log"
          onChange={(e) => void attach(e.currentTarget.files?.[0])}
        />
        <IconButton
          class="plus"
          icon={Plus}
          label={t("附加文本文件", "Attach a text file")}
          onClick={() => picker.click()}
        />
        <textarea
          ref={editor}
          rows={1}
          aria-label={t("消息", "Message")}
          placeholder={`${t("发消息给", "Message")} ${w.agent()?.name || "ENTRA"}`}
          value={w.draft()}
          onInput={(e) => w.writeDraft(e.currentTarget.value)}
          onCompositionStart={() => {
            composing = true;
          }}
          onCompositionEnd={() => {
            composing = false;
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.isComposing && !composing && e.keyCode !== 229) {
              e.preventDefault();
              follow = true;
              void w.send(p.chatStarted);
            }
          }}
        />
        <Show
          when={w.running()}
          fallback={
            <button
              class="send"
              aria-label={t("发送", "Send")}
              title={t("发送", "Send")}
              disabled={!w.draft().trim() || w.sending() || !w.agent()}
            >
              <ArrowUp size={17} />
            </button>
          }
        >
          <IconButton
            class="stop"
            icon={Square}
            label={t("停止生成", "Stop generating")}
            onClick={() => void w.cancel().catch(w.report)}
          />
        </Show>
      </form>
      </Show>
      <Show when={artifact()} keyed>
        {(item) => <ArtifactPreview item={item} close={() => setArtifact(undefined)} />}
      </Show>
    </main>
  );
}
