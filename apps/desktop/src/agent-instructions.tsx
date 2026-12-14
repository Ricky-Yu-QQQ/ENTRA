import type { Workspace } from "./workspace";
import { Show, createSignal, onMount } from "solid-js";
import type { Agent } from "@entra/contracts";
import { ApiError, api } from "./api";
import { FileText } from "./icons";
import { t } from "./preferences";

type Instructions = { content: string; version: string | null };

export function AgentInstructions(p: { w: Workspace; agent: Pick<Agent, "id" | "workspacePath"> }) {
  const cache = p.w.remoteRecords.entry(p.agent.id, "instructions");
  const [file, setFile] = createSignal<Instructions>();
  const [draft, setDraft] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [saved, setSaved] = createSignal(false);
  const [conflict, setConflict] = createSignal(false);
  const [error, setError] = createSignal("");
  const resource = () => `agents/${encodeURIComponent(p.agent.id)}/instructions`;
  const editableText = (value: Instructions) => value.content.replace(/\r\n?/gu, "\n");
  const changed = () => {
    const current = file();
    return current && draft() !== editableText(current);
  };
  function accept(value: Instructions) {
    cache?.put(value);
    setFile(value);
    setDraft(editableText(value));
  }
  function resetMessages() {
    setError("");
    setSaved(false);
    setConflict(false);
  }
  async function load() {
    if (busy()) return;
    setBusy(true);
    setError("");
    try {
      accept(await api<Instructions>(resource()));
      resetMessages();
    } catch (err) {
      setError(err instanceof ApiError && err.status === 404
        ? t("请更新工作区守护进程后再编辑指令。", "Update the workspace daemon to edit instructions.")
        : err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }
  async function save() {
    const current = file();
    if (!current || !changed() || busy() || conflict()) return;
    setBusy(true);
    resetMessages();
    try {
      const crlf = current.content.includes("\r\n") && !/[\r\n]/u.test(current.content.replaceAll("\r\n", ""));
      const content = crlf ? draft().replaceAll("\n", "\r\n") : draft();
      accept(await api<Instructions>(resource(), "PATCH", { content, expectedVersion: current.version }));
      setSaved(true);
    } catch (err) {
      const stale = err instanceof ApiError && err.status === 409;
      setConflict(stale);
      setError(stale
        ? t("磁盘上的 AGENTS.md 已修改。你可以先复制草稿，再读取文件的最新版本。", "AGENTS.md changed on disk. You can copy your draft before reloading the latest version.")
        : err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }
  if (cache?.value) accept(cache.value as Instructions);
  onMount(() => void load());

  return (
    <div class="context-instructions">
      <div class="context-instructions-file">
        <FileText size={17} aria-hidden="true" />
        <div>
          <strong>AGENTS.md</strong>
          <small title={p.agent.workspacePath}>{p.agent.workspacePath}</small>
        </div>
      </div>
      <Show when={file()} fallback={
        <Show when={error()} fallback={<p class="muted" role="status">{t("正在读取指令…", "Loading instructions…")}</p>}>
          <p class="error" role="alert">{error()}</p>
          <button type="button" class="compact" onClick={() => void load()}>{t("重试", "Retry")}</button>
        </Show>
      }>
        {(current) => (
          <form class="context-editor" onSubmit={(event) => { event.preventDefault(); void save(); }}>
            <textarea class="context-instructions-source" aria-label="AGENTS.md" spellcheck={false} rows={12}
              value={draft()} disabled={busy()} placeholder={t("# 助手指令", "# Agent instructions")}
              onInput={(event) => { setDraft(event.currentTarget.value); setSaved(false); }} />
            <p class="context-editor-hint">
              {current().version === null
                ? t("保存后会在这个工作目录创建 AGENTS.md。", "Saving creates AGENTS.md in this workspace.")
                : t("助手会在下次运行时读取已保存的指令。", "The agent reads saved instructions on its next run.")}
            </p>
            <Show when={error()}><p class="error" role="alert">{error()}</p></Show>
            <div class="context-editor-actions">
              <Show when={saved()}><span class="muted" role="status">{t("已保存", "Saved")}</span></Show>
              <Show when={conflict()} fallback={
                <button type="button" class="compact" disabled={busy() || !changed()}
                  onClick={() => { setDraft(editableText(current())); resetMessages(); }}>{t("取消修改", "Discard changes")}</button>
              }>
                <button type="button" class="compact" disabled={busy()} onClick={() => void load()}>
                  {t("放弃修改并重新读取", "Discard edits and reload")}
                </button>
              </Show>
              <button type="submit" class="primary compact" disabled={busy() || !changed() || conflict()}>
                {busy() ? t("正在保存…", "Saving…") : t("保存指令", "Save instructions")}
              </button>
            </div>
          </form>
        )}
      </Show>
    </div>
  );
}
