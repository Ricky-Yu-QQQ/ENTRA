import { approvalLoginUrl, type ConnectorAccount, type ConnectorLogin } from "@entra/contracts";
import { openUrl } from "@tauri-apps/plugin-opener";
import { createEffect, createSignal, Match, onCleanup, Show, Switch } from "solid-js";
import { api, ApiError, native } from "./api";
import github from "./assets/connectors/github.svg";
import gmail from "./assets/connectors/gmail.svg";
import { Check, CircleCheck, Copy, ExternalLink, Link2 } from "./icons";
import { t } from "./preferences";
import { Select } from "./select";
import { copyText, IconButton, Modal } from "./ui";
import { WorkspaceBrandIcon } from "./workspace-brand";

export const connectorNames = { github: "GitHub", gmail: "Gmail" };
export type DesktopConnector = keyof typeof connectorNames;
const logos = { github, gmail };
const signInHosts = {
  github: ["github.com"],
  gmail: ["accounts.google.com"],
};

export function ConnectorMark(p: { kind: DesktopConnector }) {
  return <span class="connector-mark"><img src={logos[p.kind]} alt="" /></span>;
}

function authorizationPage(login: ConnectorLogin, kind: DesktopConnector) {
  const url = approvalLoginUrl(login.url);
  return login.kind === kind && url?.protocol === "https:" && !url.port && signInHosts[kind].includes(url.hostname)
    ? url.href : undefined;
}

export function ConnectorSignIn(p: {
  kind: DesktopConnector;
  configured: boolean;
  another: boolean;
  account?: ConnectorAccount;
  configure(): void;
  token(): void;
  grant(account: ConnectorAccount): (() => void) | undefined;
  changed(): void;
  close(): void;
}) {
  const name = connectorNames[p.kind];
  const [record, setRecord] = createSignal<ConnectorLogin>();
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [pollFailed, setPollFailed] = createSignal(false);
  const [cancelFailed, setCancelFailed] = createSignal(false);
  const [copied, setCopied] = createSignal(false);
  const [nickname, setNickname] = createSignal("");
  const [write, setWrite] = createSignal(p.account?.canWrite ?? false);
  const pending = () => record()?.status === "pending";
  const cancel = (id: string) => api<ConnectorLogin>("connectors/logins/" + id, "DELETE");
  const link = () => record() && authorizationPage(record()!, p.kind);
  let disposed = false;
  let opening: Window | null = null;

  onCleanup(() => {
    disposed = true;
    opening?.close();
    if (pending() && !cancelFailed()) void cancel(record()!.id).catch(() => {});
  });

  function received(login: ConnectorLogin) {
    setRecord(login);
    if (login.status !== "pending") setError("");
    if (login.status === "connected") p.changed();
  }

  createEffect(() => {
    const login = record();
    if (login?.status !== "pending" || pollFailed() || busy()) return;
    let active = true;
    const timer = setTimeout(async () => {
      try {
        const next = await api<ConnectorLogin>("connectors/logins/" + login.id);
        if (active) received(next);
      } catch (cause) {
        if (!active) return;
        if (cause instanceof ApiError && cause.status === 404) received({ ...login, status: "failed" });
        else setPollFailed(true);
      }
    }, 1500);
    onCleanup(() => { active = false; clearTimeout(timer); });
  });

  async function close() {
    if (busy()) return;
    if (pending()) {
      setBusy(true);
      try {
        const result = await cancel(record()!.id);
        setRecord(undefined);
        if (result.status === "connected") p.changed();
      } catch (cause) {
        if (!(cause instanceof ApiError && cause.status === 404)) {
          setCancelFailed(true);
          setError("");
          setBusy(false);
          return;
        }
        setRecord(undefined);
      }
    }
    p.close();
  }

  const openFailure = () => t("浏览器未打开，请点击下方的登录链接。", "Use the link below to open the sign-in page.");
  async function start() {
    if (busy() || pending()) return;
    setBusy(true);
    setError("");
    setPollFailed(false);
    setCancelFailed(false);
    setCopied(false);
    // Reserve the tab during the click. The login URL requires an asynchronous daemon request.
    try {
      if (!native) {
        try {
          opening = window.open("about:blank", "_blank");
          if (opening) opening.opener = null;
        } catch { opening = null; }
      }
      const login = await api<ConnectorLogin>("connectors/logins", "POST", {
        kind: p.kind, write: write(), nickname: nickname().trim() || undefined,
        target: p.account?.id ?? (p.another ? "new" : undefined),
      });
      if (disposed) {
        if (login.status === "pending") await cancel(login.id);
        return;
      }
      received(login);
      if (login.status !== "pending") return;
      const url = authorizationPage(login, p.kind);
      if (!url) {
        setError(t("登录地址无效，请取消后重试。", "Invalid sign-in address. Cancel and try again."));
        return;
      }
      try {
        if (native) await openUrl(url);
        else if (opening && !opening.closed) {
          opening.location.replace(url);
          opening = null;
        } else setError(openFailure());
      } catch { setError(openFailure()); }
    } catch (cause) {
      setError(cause instanceof ApiError && cause.status === 409
        ? t("此应用正在登录，请先完成或取消上一次登录。", "Finish or cancel the current sign-in first.")
        : t("无法开始登录，请检查连接设置后重试。", "Could not start sign-in. Check connection settings and try again."));
    } finally {
      opening?.close();
      opening = null;
      setBusy(false);
    }
  }

  const title = () => record() ? t("登录 " + name, "Sign in to " + name) : t("连接 " + name, "Connect " + name);
  return <Modal class="connector-sign-in" title={title()} close={() => void close()}>
    <div class="connector-pair" aria-hidden="true">
      <WorkspaceBrandIcon /><Link2 size={17} /><ConnectorMark kind={p.kind} />
    </div>
    <Switch>
      <Match when={!p.configured}>
        <h3>{t("此工作区尚未启用 " + name + " 登录", name + " sign-in is not set up")}</h3>
        <p>{t("在工作区配置一次 OAuth 应用，应用参数和客户端密钥会加密同步到已配对的电脑。每台电脑可自行登录或加入已有账号。",
          "Set up OAuth once for this workspace. App settings and client secrets sync over encrypted connections to paired computers. Sign in separately or join an existing account.")}</p>
        <div class="form-footer">
          <Show when={p.kind === "github"}>
            <button type="button" onClick={p.token}>{t("使用令牌", "Use token")}</button>
          </Show>
          <button class="primary" type="button" onClick={p.configure}>{t("配置 OAuth", "Configure OAuth")}</button>
        </div>
      </Match>
      <Match when={!record()}>
        <p>{p.account ? t("请在浏览器中重新授权 " + p.account.label, "Reauthorize " + p.account.label + " in the browser.")
          : t("连接后，再为每个 Bot 设置权限和是否需要审批。",
            "After connecting, set access and approval preferences for each Bot.")}</p>
        <form onSubmit={(e) => { e.preventDefault(); void start(); }}>
          <Show when={p.another}>
            <label class="field">{t("账号标签（可选）", "Account label (optional)")}
              <input maxlength="40" placeholder={t("例如工作、个人", "Work or personal")}
                value={nickname()} onInput={(e) => setNickname(e.currentTarget.value)} disabled={busy()} />
            </label>
          </Show>
          <div class="field">
            <span>{t("账号权限", "Account access")}</span>
            <Select label={t("权限", "Permission")} value={write() ? "write" : "read"} disabled={busy()}
              change={(value) => setWrite(value === "write")} options={[
                { value: "read", label: t("只读", "Read only") },
                { value: "write", label: p.kind === "gmail" ? t("读取和发送邮件", "Read and send email") : t("读写", "Read and write") },
              ]} />
          </div>
          <Show when={error()}><p class="error" role="alert">{error()}</p></Show>
          <div class="form-footer">
            <button type="button" onClick={() => void close()} disabled={busy()}>{t("取消", "Cancel")}</button>
            <button type="submit" class="compact primary" disabled={busy()}>
              {busy() ? t("正在连接…", "Connecting…") : t("连接", "Connect")}<ExternalLink size={14} aria-hidden="true" />
            </button>
          </div>
        </form>
      </Match>
      <Match when={pending()}>
        <h3>{t("等待浏览器授权", "Waiting for authorization")}</h3>
        <p>{p.kind === "gmail" ? t("请在运行 ENTRA 的电脑上完成 Google 授权，然后回到此处。",
          "Complete Google sign-in on the ENTRA host, then return here.")
          : t("请在登录页输入以下设备代码，然后确认授权。", "Enter this device code on the sign-in page, then confirm access.")}</p>
        <Show when={record()?.userCode}>{(code) => (
          <div class="connector-code">
            <code>{code()}</code>
            <IconButton label={copied() ? t("已复制", "Copied") : t("复制设备代码", "Copy device code")}
              icon={copied() ? Check : Copy} onClick={() => void copyText(code()).then(
                () => { setCopied(true); setError(""); },
                () => setError(t("复制失败，请手动复制设备代码。", "Copy the device code manually.")))} />
          </div>
        )}</Show>
        <Show when={error()}><p class="error" role="alert">{error()}</p></Show>
        <Show when={pollFailed()}>
          <p class="error" role="alert">{t("读取登录状态失败。", "Could not read sign-in status.")}</p>
          <button type="button" onClick={() => setPollFailed(false)}>{t("重试", "Retry")}</button>
        </Show>
        <Show when={cancelFailed()}>
          <p class="error" role="alert">{t("未能取消登录，请重试。仅关闭窗口后，浏览器中的授权可能仍然有效。",
            "Could not cancel sign-in. Try again. Closing this window alone may leave sign-in active.")}</p>
        </Show>
        <div class="form-footer">
          <Show when={link()}>{(url) => <a href={url()} target="_blank" rel="noopener noreferrer" onClick={(event) => {
            if (!native) return;
            event.preventDefault();
            void openUrl(url()).then(() => setError(""), () => setError(openFailure()));
          }}>{t("打开登录页", "Open sign-in page")}<ExternalLink size={14} aria-hidden="true" /></a>}</Show>
          <Show when={cancelFailed()}>
            <button type="button" disabled={busy()} onClick={p.close}>{t("仅关闭窗口", "Close window only")}</button>
          </Show>
          <button type="button" disabled={busy()} onClick={() => void close()}>{t("取消登录", "Cancel sign-in")}</button>
        </div>
      </Match>
      <Match when={record()?.status === "connected"}>
        <h3 role="status"><CircleCheck size={18} />{t("账号已连接", "Account connected")}</h3>
        <p>{record()?.account?.label}</p>
        <div class="form-footer">
          <button onClick={p.close}>{t("完成", "Done")}</button>
          <Show when={record()?.account && p.grant(record()!.account!)} keyed>{grant =>
            <button class="primary" onClick={grant}>{t("授权 Bot", "Grant Bot access")}</button>}
          </Show>
        </div>
      </Match>
      <Match when={record()}>
        <p role="alert" class="error">{record()?.reason === "already_connected"
          ? t("此账号已连接，请选择另一个账号。", "Already connected. Choose another account.")
          : record()?.reason === "account_mismatch" ? t("请选择原账号重新授权。", "Choose the original account to reauthorize.")
          : record()?.status === "failed" ? t("授权未完成，请检查账号后重试。", "Authorization failed. Check your account and try again.")
          : t("登录已取消。", "Sign-in was cancelled.")}</p>
        <div class="form-footer">
          <button type="button" onClick={p.close}>{t("关闭", "Close")}</button>
          <button type="button" class="primary" disabled={busy()} onClick={() => void start()}>{t("重试", "Retry")}</button>
        </div>
      </Match>
    </Switch>
  </Modal>;
}
