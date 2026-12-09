import { For, Show, createSignal } from "solid-js";
import { parseWorkspaceItemId, type WorkspaceDelegation } from "@entra/contracts";
import { api, apiAt, requestId } from "./api";
import { ChevronRight, ListChecks } from "./icons";
import { stateText } from "./planning";
import { t } from "./preferences";
import { Modal } from "./ui";
import type { Workspace } from "./workspace";
import { workspaceAddress } from "./workspace-address";

export function DelegationCard(p: { entry: WorkspaceDelegation; w: Workspace; updated(): void }) {
  const [followUp, setFollowUp] = createSignal(false);
  const [brief, setBrief] = createSignal("");
  const [error, setError] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const targetHost = () => p.w.directory()?.hosts.find(({ id }) => id === p.entry.targetHostId);
  const destination = () => p.entry.targetConversationId && workspaceAddress(p.entry.targetHostId, p.entry.targetConversationId);
  const closed = () => ["COMPLETED", "FAILED", "CANCELLED"].includes(p.entry.status);
  const status = () => p.entry.cancellationPending ? t("等待确认取消", "Cancellation pending")
    : p.entry.status === "PENDING_DELIVERY" ? t("等待送达", "Waiting to deliver") : stateText(p.entry.status);
  let followUpId = requestId();
  async function decide(approvalId: string, approved: boolean) {
    setBusy(true);
    setError("");
    try {
      await apiAt(p.entry.targetHostId, `approvals/${approvalId}/resolve`, "POST", { approved });
      p.updated();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }
  async function change(action: "cancel" | "retry" | "follow-up") {
    if (busy()) return;
    const resource = `workspace/delegations/${p.entry.id}/${action}`;
    const sourceHostId = parseWorkspaceItemId(p.entry.conversationId)?.hostId;
    const body = action === "follow-up" ? { message: brief().trim(), requestId: followUpId } : {};
    setError("");
    setBusy(true);
    try {
      if (sourceHostId) await apiAt(sourceHostId, resource, "POST", body);
      else await api(resource, "POST", body);
      if (action === "follow-up") {
        setBrief("");
        setFollowUp(false);
        followUpId = requestId();
      }
      p.updated();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }
  return <article class="workspace-delegation">
    <div class="workspace-delegation-heading">
      <ListChecks size={16} aria-hidden="true" />
      <strong>{p.entry.targetName}</strong>
      <span>{targetHost()?.name}</span>
    </div>
    <p>{p.entry.message}</p>
    <div class="workspace-delegation-status" role="status">
      {status()}<Show when={targetHost() && !targetHost()?.online}> · {t("主机离线", "Host offline")}</Show>
    </div>
    <Show when={p.entry.errorMessage || error()}><p class="error" role="alert">{error() || p.entry.errorMessage}</p></Show>
    <For each={p.entry.approvals}>{(approval) => (
      <section class="structured-message chat-approval">
        <header class="structured-choice-header">
          <strong>{t("需要批准", "Approval required")}</strong><span class="muted">{approval.toolName}</span>
        </header>
        <p>{approval.summary}</p>
        <code>{approval.commandOrArgs}</code>
        <div class="structured-actions">
          <button type="button" disabled={busy() || !targetHost()?.online} onClick={() => void decide(approval.id, false)}>{t("拒绝", "Reject")}</button>
          <button type="button" class="primary" disabled={busy() || !targetHost()?.online} onClick={() => void decide(approval.id, true)}>{t("批准", "Approve")}</button>
        </div>
      </section>
    )}</For>
    <div class="detail-actions">
      <Show when={destination() && targetHost()?.online}>
        <a class="timeline-link" href={`#chat/${encodeURIComponent(destination()!)}`}>
          {p.entry.status === "WAITING_APPROVAL" ? t("查看审批", "View approval") : t("查看任务", "Open task")}
          <ChevronRight size={14} />
        </a>
      </Show>
      <Show when={!closed() && !p.entry.cancellationPending}>
        <button type="button" disabled={busy()} onClick={() => void change("cancel")}>{t("取消任务", "Cancel task")}</button>
      </Show>
      <Show when={["FAILED", "CANCELLED"].includes(p.entry.status) && p.entry.attemptCount < (p.entry.maxAttempts ?? 1)}>
        <button type="button" disabled={busy()} onClick={() => void change("retry")}>{t("重试", "Retry")}</button>
      </Show>
      <Show when={p.entry.targetTaskId && p.entry.status !== "CANCELLED" && !p.entry.cancellationPending}>
        <button type="button" onClick={() => setFollowUp(!followUp())}>{t("补充说明", "Follow up")}</button>
      </Show>
    </div>
    <Show when={followUp()}>
      <form onSubmit={(event) => { event.preventDefault(); void change("follow-up"); }}>
        <label class="field">{t("补充说明", "Follow-up")}
          <textarea rows={2} value={brief()} maxLength={4000} onInput={(event) => setBrief(event.currentTarget.value)} />
        </label>
        <button type="submit" disabled={!brief().trim() || busy()}>{t("发送补充", "Send follow-up")}</button>
      </form>
    </Show>
  </article>;
}
