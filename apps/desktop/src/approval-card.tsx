import { ApprovalPreview, connectorPreview } from "./approval-preview";
import { createMemo, For, Match, Show, Switch, createResource, createSignal, createUniqueId } from "solid-js";
import { openUrl } from "@tauri-apps/plugin-opener";
import { approvalAnswers, approvalLoginUrl, forgetMemoryApprovalTool, type Approval, type ApprovalField } from "@entra/contracts";
import { api, apiAt, native } from "./api";
import { t } from "./preferences";

type CardApproval = Pick<Approval, "id" | "toolName" | "summary" | "commandOrArgs" | "interaction">;

export function ApprovalCard(p: { approval: CardApproval; hostId?: string; disabled?: boolean; resolved(approval: Approval): void }) {
  const resource = () => `approvals/${encodeURIComponent(p.approval.id)}`;
  const forgetMemory = () => p.approval.toolName === forgetMemoryApprovalTool;
  const interaction = () => p.approval.interaction;
  const form = () => { const value = interaction(); return value?.type === "form" ? value : undefined; };
  const login = () => { const value = interaction(); return value?.type === "url" ? approvalLoginUrl(value.url) : undefined; };
  const blocked = () => { const value = interaction(); return value?.type === "blocked" ? value.reason : undefined; };
  const request = <T,>(path: string, method?: string, body?: unknown) =>
    p.hostId ? apiAt<T>(p.hostId, path, method, body) : api<T>(path, method, body);
  const [memoryPreview, { refetch }] = createResource(() => forgetMemory() && !p.disabled && resource(), async (path) => {
    const memory = await request<{ title?: unknown; content?: unknown }>(`${path}/memory`).catch(() => null);
    return typeof memory?.title === "string" && typeof memory.content === "string"
      ? { title: memory.title, content: memory.content } : null;
  });
  const preview = createMemo(() => !interaction() ? connectorPreview(p.approval) : undefined);
  const [remember, setRemember] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [done, setDone] = createSignal(false);
  const [error, setError] = createSignal("");
  const [openedLogin, setOpenedLogin] = createSignal(false);
  const [answers, setAnswers] = createSignal<Record<string, unknown>>({});
  const unavailable = () => p.disabled || busy();
  const approveDisabled = () => unavailable() || !!blocked() || (forgetMemory() && !memoryPreview()) || (!!login() && !openedLogin());

  async function decide(approved: boolean) {
    if (unavailable() || (approved && approveDisabled())) return;
    setBusy(true);
    setError("");
    try {
      const fields = form()?.fields;
      const parameters = approved && fields ? approvalAnswers(fields, answers()) : undefined;
      const { approval } = await request<{ approval: Approval }>(`${resource()}/resolve`, "POST", { approved, parameters, rememberConnector: approved && preview()?.scope && remember() || undefined });
      if (approval.status !== "pending") {
        setDone(true);
        p.resolved(approval);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }

  async function openLogin(event: MouseEvent, url: URL) {
    if (unavailable()) { event.preventDefault(); return; }
    if (native) {
      event.preventDefault();
      try { await openUrl(url.href); }
      catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); return; }
    }
    setOpenedLogin(true);
  }

  return <Show when={!done()}>
    <form class="structured-message chat-approval" onSubmit={(event) => { event.preventDefault(); void decide(true); }}>
      <header class="structured-choice-header">
        <strong>{forgetMemory() ? t("遗忘记忆", "Forget memory") : form() ? t("回答助手", "Answer assistant")
          : login() ? t("登录请求", "Sign-in request") : preview()?.title ?? t("需要批准", "Approval required")}</strong>
        <Show when={preview()}><span class="muted">{t("等待批准","Pending")}</span></Show>
      </header>
      <Show when={forgetMemory()} fallback={<>
        <Show when={!interaction()} fallback={<p>{p.approval.summary}</p>}>
          <ApprovalPreview request={p.approval} preview={preview()} />
        </Show>
      </>}>
        <Show when={memoryPreview()} keyed fallback={<div role="status">
          <p class="muted">{memoryPreview.loading ? t("正在加载记忆…", "Loading memory…") : t("无法读取待遗忘的记忆。", "The memory is unavailable.")}</p>
          <Show when={!memoryPreview.loading && !p.disabled}><button type="button" onClick={() => void refetch()}>{t("重试", "Retry")}</button></Show>
        </div>}>
          {(memory) => <><strong>{memory.title}</strong><p class="memory-approval-content">{memory.content}</p></>}
        </Show>
      </Show>
      <Show when={blocked()}>{(reason) => <p role="status">{reason()}</p>}</Show>
      <For each={form()?.fields}>{(field) => <ApprovalFieldInput field={field}
        value={Object.hasOwn(answers(), field.id) ? answers()[field.id] : field.defaultValue}
        disabled={!!unavailable()} change={(value) => setAnswers((current) => ({ ...current, [field.id]: value }))} />}</For>
      <Show when={login()} keyed>{(url) => <div class="approval-login">
        <p>{url.hostname}</p>
        <Show when={!p.disabled}>
          <a href={url.href} target="_blank" rel="noopener noreferrer" onClick={(event) => void openLogin(event, url)}>{t("打开登录", "Open sign-in")}</a>
        </Show>
      </div>}</Show>
      <Show when={error()}><p class="error" role="alert">{error()}</p></Show>
      <Show when={preview()?.scope && !p.disabled}>
        <label class="approval-choice"><input type="checkbox" checked={remember()} disabled={busy()}
          onChange={event => setRemember(event.currentTarget.checked)} />
          {t("此 Bot 以后免审批","Allow this Bot without approval")} · {preview()?.fields.account}
          {preview()?.fields.repository ? " / " + preview()?.fields.repository : ""} · {preview()?.scope}
        </label>
      </Show>
      <div class="structured-actions">
        <button type="button" disabled={unavailable()} onClick={() => void decide(false)}>
          {form() || login() ? t("取消请求", "Cancel request") : t("拒绝", "Reject")}
        </button>
        <Show when={!blocked()}>
          <button type="submit" class="primary" disabled={approveDisabled()}>
            {form() ? t("提交回答", "Submit answers") : login() ? t("继续", "Continue") : preview() ? remember() ? t("允许并保存规则","Allow and save rule") : t("仅允许这次","Allow once") : t("批准", "Approve")}
          </button>
        </Show>
      </div>
    </form>
  </Show>;
}

function ApprovalFieldInput(p: { field: ApprovalField; value: unknown; disabled: boolean; change(value: unknown): void }) {
  const id = createUniqueId();
  const choices = () => Array.isArray(p.value) ? p.value as string[] : [];
  return <div class="structured-field">
    <label for={id}>{p.field.label}</label>
    <Show when={p.field.description && p.field.description !== p.field.label}><small>{p.field.description}</small></Show>
    <Switch>
      <Match when={p.field.kind === "choices"}>
        <div id={id} role="group" aria-label={p.field.label}>
          <For each={p.field.options}>{(option) => <label class="approval-choice">
            <input type="checkbox" disabled={p.disabled} checked={choices().includes(option.value)}
              onChange={(event) => p.change(event.currentTarget.checked ? [...choices(), option.value] : choices().filter((value) => value !== option.value))} />
            <span>{option.label}</span>
          </label>}</For>
        </div>
      </Match>
      <Match when={p.field.kind === "boolean" || (p.field.kind === "choice" && !p.field.allowOther && !p.field.secret)}>
        <select id={id} disabled={p.disabled} required={p.field.required} value={String(p.value ?? "")}
          onChange={(event) => {
            const value = event.currentTarget.value;
            p.change(p.field.kind === "boolean" && value ? value === "true" : value);
          }}>
          <option value="">{t("请选择", "Select")}</option>
          <Show when={p.field.kind === "boolean"} fallback={<For each={p.field.options}>{(option) =>
            <option value={option.value}>{option.description ? `${option.label} · ${option.description}` : option.label}</option>}</For>}>
            <option value="true">{t("是", "Yes")}</option><option value="false">{t("否", "No")}</option>
          </Show>
        </select>
      </Match>
      <Match when={true}>
        <input id={id} type={p.field.secret ? "password" : p.field.kind === "number" || p.field.kind === "integer" ? "number" : "text"}
          step={p.field.kind === "integer" ? "1" : "any"} autocomplete="off" disabled={p.disabled} required={p.field.required}
          list={p.field.allowOther && !p.field.secret ? `${id}-options` : undefined} value={String(p.value ?? "")}
          onInput={(event) => p.change(event.currentTarget.value)} />
        <Show when={p.field.allowOther && !p.field.secret}>
          <datalist id={`${id}-options`}><For each={p.field.options}>{(option) => <option value={option.value} label={option.description ?? option.label} />}</For></datalist>
        </Show>
      </Match>
    </Switch>
  </div>;
}
