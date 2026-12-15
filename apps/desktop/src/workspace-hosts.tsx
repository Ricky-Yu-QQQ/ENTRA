import { For, Show, createMemo, createResource, createSignal, onCleanup } from "solid-js";
import {
  WorkspaceHostIdentitySchema, WorkspaceInviteSchema, WorkspaceJoinAttemptSchema,
  WorkspaceTailnetConnectionsSchema, type WorkspaceTailnetLink,
  type WorkspaceHost, type WorkspaceInvite, type WorkspaceJoinAttempt,
} from "@entra/contracts";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ApiError, api, native } from "./api";
import { ClipboardPaste, ExternalLink, Link2, QrCode, X } from "./icons";
import { t } from "./preferences";
import { IconButton, Modal, textField } from "./ui";
import { WorkspaceBrandIcon, WorkspaceWordmark } from "./workspace-brand";
import type { ManagementProps } from "./workbench";

function InviteHost(p: { close(): void }) {
  const [endpoint, setEndpoint] = createSignal("");
  const [result, setResult] = createSignal<{ invite: WorkspaceInvite; image: string }>();
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [remaining, setRemaining] = createSignal(0);
  let timer: ReturnType<typeof setInterval> | undefined;
  let disposed = false;
  onCleanup(() => { disposed = true; clearInterval(timer); });

  async function generate(event: SubmitEvent) {
    event.preventDefault();
    if (busy()) return;
    setBusy(true);
    setError("");
    try {
      const [qr, { invite }] = await Promise.all([
        import("qrcode"), api<{ invite: WorkspaceInvite }>("workspace/invites", "POST", { endpoint: endpoint().trim() || undefined }),
      ]);
      const image = await qr.toDataURL(JSON.stringify(invite), { width: 256, margin: 4 });
      if (disposed) return;
      const tick = () => {
        setRemaining(Math.max(0, Math.ceil((Date.parse(invite.expiresAt) - Date.now()) / 1000)));
        if (!remaining()) {
          clearInterval(timer);
          setResult(undefined);
          setError(t("邀请码已过期，请重新生成。", "The invitation expired. Generate a new code."));
        }
      };
      setResult({ invite, image });
      timer = setInterval(tick, 1000);
      tick();
    } catch (reason) {
      if (!disposed) setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (!disposed) setBusy(false);
    }
  }

  return <Modal title={t("邀请主机", "Invite a host")} close={p.close}>
    <Show when={result()} fallback={<form onSubmit={generate}>
      <label class="field">
        {t("工作区地址", "Workspace address")}
        <input value={endpoint()} onInput={(e) => setEndpoint(e.currentTarget.value)}
          placeholder={t("留空优先使用 Tailscale 域名", "Leave blank to prefer the Tailscale DNS name")} />
      </label>
      <Show when={error()}><p class="error" role="alert">{error()}</p></Show>
      <div class="form-footer">
        <button type="button" onClick={p.close}>{t("关闭", "Close")}</button>
        <button class="primary" disabled={busy()}>{t("生成邀请二维码", "Generate invitation QR")}</button>
      </div>
    </form>}>{(value) => <div class="pair-result workspace-invitation">
      <img width="256" height="256" src={value().image} alt={t("工作区邀请二维码", "Workspace invitation QR code")} />
      <span>{value().invite.endpoint}</span>
      <p>{t("在另一台电脑打开「加入工作区」，导入这张图片。", "Open Join workspace on the other computer and import this image.")}</p>
      <small>{t("剩余有效时间", "Expires in")} {remaining()} {t("秒", "s")}</small>
      <a class="artifact-save" href={value().image} download="entra-workspace-invite.png">{t("保存二维码图片", "Save QR image")}</a>
      <label class="field">
        {t("邀请内容", "Invitation text")}
        <textarea readOnly rows={2} value={JSON.stringify(value().invite)} onFocus={(e) => e.currentTarget.select()} />
      </label>
    </div>}</Show>
  </Modal>;
}

async function readQr(file: File): Promise<string> {
  if (!/^image\/(?:png|jpeg|webp|gif)$/u.test(file.type) || file.size > 12 * 1024 * 1024) {
    throw new Error(t("请选择 12 MB 以内的 PNG、JPEG、WebP 或 GIF 图片。", "Choose a PNG, JPEG, WebP, or GIF image up to 12 MB."));
  }
  const data = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === "string" ? resolve(reader.result) : reject();
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
  const image = new Image();
  image.src = data;
  await image.decode();
  const canvas = document.createElement("canvas");
  const scale = Math.min(1, 2048 / Math.max(image.naturalWidth, image.naturalHeight));
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  const context = canvas.getContext("2d");
  if (!context) throw new Error(t("无法读取这个图片。", "This image could not be read."));
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  const { default: jsQR } = await import("jsqr");
  const decoded = jsQR(context.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height);
  if (!decoded) throw new Error(t("图片里没有找到二维码。可以裁剪后重试，或粘贴邀请内容。", "No QR code was found. Try a closer crop or paste the invitation text."));
  return decoded.data;
}

function parseInvitation(value: string): WorkspaceInvite {
  try {
    if (value.length <= 2048) {
      const text = value.trim();
      const markdown = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/iu.exec(text);
      const parsed = WorkspaceInviteSchema.safeParse(JSON.parse(markdown?.[1] ?? text));
      if (parsed.success) return parsed.data;
    }
  } catch { /* The same message covers unreadable text and other QR formats. */ }
  throw new Error(t("需要 ENTRA 的工作区邀请。", "An ENTRA workspace invitation is required."));
}

function joinError(error: unknown, viaEmbeddedTailnet = false): string {
  if (!(error instanceof ApiError)) return error instanceof Error ? error.message : String(error);
  if (error.code === "WORKSPACE_JOIN_EXPIRED") {
    return t("邀请码无效或已过期，请让工作区主机重新生成。", "The invitation is invalid or expired. Generate a new one on the workspace host.");
  }
  if (error.code === "WORKSPACE_TAILNET_DOWNLOAD") {
    return t("无法下载或验证 Tailscale 组件。请检查网络后重试。", "Could not download or verify the Tailscale component. Check the connection and retry.");
  }
  if (error.code === "WORKSPACE_TAILNET_START" || error.code === "WORKSPACE_TAILNET_LOGIN") {
    return t("ENTRA 内置 Tailscale 暂未就绪，请重试加入。", "Tailscale inside ENTRA could not start or sign in. Retry joining.");
  }
  if (error.code === "WORKSPACE_TAILNET_SERVE") {
    return t("内置 Tailscale 无法提供本机的 ENTRA 端口，请重试加入。", "The embedded Tailnet could not share this host’s ENTRA port. Retry joining.");
  }
  const code = /^WORKSPACE_JOIN_(IDENTITY|REDEEM)_([A-Z_]+)$/u.exec(error.code ?? "");
  if (!code) return error.message;
  const stage = code[1] === "IDENTITY" ? t("主机身份校验失败。", "Host identity check failed.")
    : t("邀请兑换失败。", "Invitation redemption failed.");
  const connection = {
    TIMEOUT: t("等待响应超时。", "The request timed out."),
    CONNECTION: t("请求因网络错误中断。", "A network error interrupted the request."),
    REFUSED: t("目标端口拒绝连接。", "The destination port refused the connection."),
    NO_RESPONSE: t("连接在收到 HTTP 响应前关闭。", "The connection closed before an HTTP response arrived."),
  };
  const connectionError = connection[code[2] as keyof typeof connection];
  if (connectionError) {
    const guidance = viaEmbeddedTailnet ? t(
      "请确认 Tailscale 登录时选中了邀请主机所在的 Tailnet，再检查邀请主机的 TCP Serve 端口。",
      "Check that you selected the invitation host’s Tailnet during sign-in, then check its TCP Serve port.",
    ) : t(
      "请先在加入端（运行 ENTRA 守护进程的电脑）确认邀请地址可达。若使用 Tailscale，请确认加入端已接入同一 Tailnet，再检查邀请主机的 TCP Serve 端口。",
      "Check that the invitation address is reachable from the computer running the joining ENTRA daemon. If using Tailscale, check that it is on the same Tailnet, then check the invitation host’s TCP Serve port.",
    );
    return `${stage} ${connectionError} ${guidance}`;
  }
  const detail = {
    INVALID_RESPONSE: t("邀请地址返回的内容无法识别。请核对地址和端口。", "The invitation address returned an invalid response. Check the address and port."),
    DECLINED: t(`邀请主机拒绝了请求（HTTP ${error.status}）。`, `The host rejected the request (HTTP ${error.status}).`),
    INVALID_CODE: t("邀请码无效、已过期或已使用，请生成新的邀请。", "The code is invalid, expired, or already used. Generate a new invitation."),
    IDENTITY_MISMATCH: t("服务器身份与邀请不符。请从邀请主机重新生成二维码。", "The server identity does not match the invitation. Generate a new QR code on the host."),
  };
  const reason = detail[code[2] as keyof typeof detail];
  return reason ? `${stage} ${reason}` : error.message;
}

function joinProgressLabel(progress: WorkspaceJoinAttempt | undefined) {
  switch (progress?.step ?? progress?.phase) {
    case "direct": return t("正在尝试直连并校验邀请主机…", "Checking the invitation host over a direct connection…");
    case "starting": return t("正在启动 ENTRA 内置 Tailscale…", "Starting Tailscale inside ENTRA…");
    case "connecting": return t("正在连接 Tailnet…", "Connecting to the Tailnet…");
    case "identity": return t("已加入 Tailnet，正在校验邀请主机身份…", "Connected to the Tailnet. Verifying the invitation host…");
    case "listening": return t("正在准备工作区主机连接…", "Preparing workspace host connections…");
    case "preparing_tailnet": return t("正在准备 ENTRA 内置 Tailscale…", "Preparing Tailscale inside ENTRA…");
    case "login": return t("在浏览器登录 Tailscale 并选择邀请主机所在的 Tailnet。入网后会自动继续。",
      "Sign in to Tailscale in the browser and select the invitation host’s Tailnet. Pairing continues automatically.");
    case "approval": return t("正在等待 Tailnet 管理员批准这台电脑。批准后会自动继续。",
      "Waiting for the Tailnet administrator to approve this computer. Pairing continues after approval.");
    case "redeeming": return t("正在完成工作区配对…", "Completing workspace pairing…");
    default: return t("正在连接并校验邀请主机…", "Connecting to the invitation host and checking its identity…");
  }
}

const joinAttemptsPath = "workspace/join/attempts";
const joinFinished = (state: WorkspaceJoinAttempt) => ["joined", "failed", "cancelled"].includes(state.phase);

export function JoinWorkspace(p: { close(): void; joined(): void }) {
  const [pasting, setPasting] = createSignal(false);
  const [text, setText] = createSignal("");
  const [invite, setInvite] = createSignal<WorkspaceInvite>();
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [progress, setProgress] = createSignal<WorkspaceJoinAttempt>();
  const [cancelling, setCancelling] = createSignal(false);
  const choosing = () => !invite() && !pasting();
  let picker!: HTMLInputElement;
  let invitationField: HTMLTextAreaElement | undefined;
  let reading = 0;
  function showPaste() {
    setPasting(true);
    queueMicrotask(() => invitationField?.focus());
  }
  const activeAttempt = () => {
    const current = progress();
    return current && !joinFinished(current) ? current : undefined;
  };
  onCleanup(() => {
    reading++;
    const current = activeAttempt();
    if (current && current.phase !== "redeeming") {
      void api(joinAttemptsPath + "/" + current.id, "DELETE").catch(() => undefined);
    }
  });
  async function scan(file: File | undefined) {
    if (!file || busy() || activeAttempt()) return;
    const attempt = ++reading;
    setBusy(true);
    setError("");
    setProgress(undefined);
    setInvite(undefined);
    try {
      const decoded = await readQr(file);
      if (attempt !== reading) return;
      setInvite(parseInvitation(decoded));
      setText("");
    } catch (reason) {
      if (attempt === reading) setError(reason instanceof Error ? reason.message : t("无法读取图片。", "The image could not be read."));
    } finally {
      if (attempt === reading) setBusy(false);
    }
  }
  async function openLogin(url: string) {
    try { await openUrl(url); }
    catch { setError(t("无法打开浏览器，请点击 Tailscale 登录重试。", "Could not open the browser. Select Tailscale sign-in to retry.")); }
  }
  async function close() {
    const current = activeAttempt();
    if (cancelling() || current?.phase === "redeeming") return;
    if (current) {
      setCancelling(true);
      try {
        await api(joinAttemptsPath + "/" + current.id, "DELETE");
        setProgress(undefined);
      } catch (reason) {
        setError(joinError(reason));
        return;
      } finally { setCancelling(false); }
    }
    p.close();
  }
  async function join(switchTailnet = false) {
    if (busy()) return;
    setError("");
    const attempt = ++reading;
    try {
      const candidate = invite() ?? parseInvitation(text());
      if (Date.parse(candidate.expiresAt) <= Date.now()) {
        throw new Error(t("邀请码已过期，请让工作区主机重新生成。", "The invitation expired. Generate a new code on the workspace host."));
      }
      if (!invite()) {
        setInvite(candidate);
        setText("");
        return;
      }
      setBusy(true);
      let current = activeAttempt();
      if (!current) {
        setProgress(undefined);
        try {
          current = WorkspaceJoinAttemptSchema.parse(await api(joinAttemptsPath, "POST", { invite: candidate, switchTailnet }));
        } catch (reason) {
          if (!(reason instanceof ApiError) || reason.status !== 404 || switchTailnet) throw reason;
          await api("workspace/join", "POST", candidate);
          if (attempt === reading) p.joined();
          return;
        }
      }
      const resource = joinAttemptsPath + "/" + current.id;
      if (attempt !== reading) {
        if (!joinFinished(current)) void api(resource, "DELETE").catch(() => undefined);
        return;
      }
      let offered: string | undefined;
      while (attempt === reading) {
        setProgress(current);
        if (current.phase === "joined") { p.joined(); return; }
        if (current.phase === "cancelled") return;
        if (current.failure) throw new ApiError(current.failure.status, current.failure.message, current.failure.code);
        if (current.phase === "failed") throw new Error(t("工作区配对失败，请重试。", "Workspace pairing failed. Retry the invitation."));
        if (native && current.loginUrl && current.loginUrl !== offered) {
          offered = current.loginUrl;
          void openLogin(offered);
        }
        await new Promise((resolve) => setTimeout(resolve, 750));
        if (attempt !== reading) return;
        current = WorkspaceJoinAttemptSchema.parse(await api(resource));
      }
    } catch (reason) {
      if (attempt === reading) setError(joinError(reason, progress()?.canSwitchTailnet));
    } finally {
      if (attempt === reading) setBusy(false);
    }
  }
  return <Modal title={t("加入工作区", "Join workspace")} close={() => void close()}
    class={choosing() ? "workspace-entry-dialog" : "workspace-join-dialog"} showHeader={!choosing()}>
    <form onSubmit={(event) => { event.preventDefault(); void join(); }} onPaste={(event) => {
      const image = [...(event.clipboardData?.items ?? [])].find((item) => item.kind === "file" && item.type.startsWith("image/"))?.getAsFile();
      if (image) { event.preventDefault(); void scan(image); }
    }}>
      <input ref={picker} type="file" hidden aria-label={t("二维码图片", "QR code image")}
        accept="image/png,image/jpeg,image/webp,image/gif" disabled={busy()} onChange={(event) => {
          void scan(event.currentTarget.files?.[0]);
          event.currentTarget.value = "";
        }} />
      <Show when={invite()} fallback={
        <Show when={pasting()} fallback={
          <div class="workspace-entry-content">
            <div class="login-bar" data-tauri-drag-region />
            <IconButton class="workspace-entry-close" icon={X} label={t("关闭", "Close")} onClick={() => void close()} />
            <div class="workspace-entry-card">
              <header class="workspace-entry-brand">
                <WorkspaceBrandIcon alt="ENTRA" />
                <WorkspaceWordmark />
                <p>{t("扫码或使用邀请信息接入工作区", "Scan a QR code or paste an invitation to join a workspace")}</p>
              </header>
              <div class="workspace-entry-actions" aria-label={t("登录方式", "Sign-in method")}>
                <button type="button" class="workspace-entry-scan" disabled={busy()} onClick={() => picker.click()}>
                  <QrCode size={20} />{t("扫码登录", "Scan QR code")}
                </button>
                <button type="button" disabled={busy()} onClick={showPaste}>
                  <ClipboardPaste size={20} />{t("粘贴邀请信息登录", "Paste an invitation")}
                </button>
              </div>
              <Show when={busy()}><p class="muted" role="status">{t("正在读取二维码…", "Reading QR code…")}</p></Show>
              <Show when={error()}><p class="error" role="alert">{error()}</p></Show>
            </div>
          </div>
        }>
          <label class="field">
            {t("邀请内容", "Invitation text")}
            <textarea ref={invitationField} rows={3} value={text()} maxLength={2048} disabled={busy()}
              placeholder={t("也可以在这里粘贴二维码截图", "You can paste a QR screenshot here, too")}
              onInput={(event) => setText(event.currentTarget.value)} />
          </label>
          <button type="button" disabled={busy()} onClick={() => picker.click()}>
            <QrCode size={16} />{t("选择二维码图片", "Choose QR image")}
          </button>
        </Show>
      }>{(value) =>
        <div class="workspace-join-review">
          <strong>{value().name}</strong><span>{value().endpoint}</span>
          <p>{t("加入后，可从工作区打开此电脑的 Bot 对话，也可以向这些 Bot 委派任务。", "After joining, workspace clients can open this computer’s Bot chats and delegate tasks to its Bots.")}</p>
          <button type="button" disabled={busy() || !!activeAttempt()}
            onClick={() => { setInvite(undefined); setProgress(undefined); setError(""); }}>{t("换一个邀请", "Use another invitation")}</button>
        </div>
      }</Show>
      <Show when={!choosing()}>
        <Show when={busy() && invite()}><p role="status">{joinProgressLabel(progress())}</p></Show>
        <Show when={error()}><p class="error" role="alert">{error()}</p></Show>
        <div class="form-footer">
          <button type="button" disabled={cancelling() || progress()?.phase === "redeeming"} onClick={() => void close()}>
            {busy() && invite() ? t("取消加入", "Cancel join") : t("关闭", "Close")}
          </button>
          <Show when={!busy()}>
            <Show when={progress()?.canSwitchTailnet}>
              <button type="button" onClick={() => void join(true)}>{t("重新登录 Tailscale", "Sign in to Tailscale again")}</button>
            </Show>
            <button class="primary" disabled={cancelling() || !invite() && !text().trim()}>
              {invite() ? t("确认加入", "Confirm and join") : t("读取邀请", "Read invitation")}
            </button>
          </Show>
          <Show when={progress()?.loginUrl}>{(url) => <a class="primary runner-browser-link" href={url()} target="_blank"
            rel="noopener noreferrer" onClick={(event) => {
              if (native) {
                event.preventDefault();
                void openLogin(url());
              }
            }}>
            {t("打开 Tailscale 登录", "Open Tailscale sign-in")} <ExternalLink size={13} />
          </a>}</Show>
        </div>
      </Show>
    </form>
  </Modal>;
}

export function hostConnectionLabel(host: WorkspaceHost): string {
  if (host.online) return t("在线", "Online");
  return host.reconnecting ? t("正在重连", "Reconnecting") : t("离线", "Offline");
}

export function hostStatusLabel(host: WorkspaceHost, localHostId?: string): string {
  const platform = host.platform === "macos" ? "macOS" : host.platform === "linux" ? "Linux" : "";
  const status = host.id === localHostId ? t("此电脑", "This computer") : hostConnectionLabel(host);
  return [platform, status].filter(Boolean).join(" · ");
}

function tailnetLinkLabel(link: WorkspaceTailnetLink | null): string {
  if (!link) return t("Tailscale 暂不可测", "Tailscale measurement unavailable");
  const path = {
    direct: t("直连", "Direct"),
    derp: t("DERP 中继", "DERP relay"),
    "peer-relay": t("节点中继", "Peer relay"),
  }[link.path];
  const time = link.latencyMs < 1 ? "<1" : Math.round(link.latencyMs);
  return `Tailscale ${time} ms · ${path}`;
}

export function WorkspaceHostsPanel(p: ManagementProps & { networkRevision: number }) {
  const [dialog, setDialog] = createSignal<"invite" | "join">();
  const directory = p.w.directory;
  const measurementSource = createMemo(() => {
    const current = directory();
    if (!current) return false;
    const peers = current.hosts.filter((host) => host.id !== current.hostId && host.online).map(({ id }) => id).sort();
    return peers.length ? [current.workspaceId, current.hostId, p.networkRevision, ...peers].join("/") : false;
  });
  const [measurements] = createResource(measurementSource, async (source) => {
    try {
      const value = WorkspaceTailnetConnectionsSchema.parse(await api("workspace/tailscale"));
      return { source, hosts: value.hosts };
    } catch {
      // Older daemons still supply the regular host status.
      return undefined;
    }
  });
  function connectionLabel(host: WorkspaceHost): string | undefined {
    const current = measurements();
    if (!host.online || !current || current.source !== measurementSource()) return;
    const sample = current.hosts[host.id];
    if (sample !== undefined) return tailnetLinkLabel(sample);
  }
  async function changed() {
    await p.w.refresh();
    p.w.changed();
  }
  function rename(host: WorkspaceHost) {
    p.show({
      title: t("重命名主机", "Rename host"),
      fields: [textField("name", t("主机名称", "Host name"), host.name)],
      submit: async (values) => {
        const name = WorkspaceHostIdentitySchema.shape.name.safeParse(values.name);
        if (!name.success || /\p{Cc}/u.test(name.data)) {
          throw new Error(t("请输入 1 到 128 字符的单行主机名称。", "Enter a single-line host name of 1 to 128 characters."));
        }
        await api(`workspace/hosts/${host.id}`, "PATCH", { name: name.data });
        await changed();
      },
    });
  }
  return <Show when={directory()}>{(info) => {
    const member = () => info().workspaceId !== info().hostId;
    const canInvite = () => info().mesh || !member();
    const canJoin = () => info().mesh ? !info().shared : !member();
    const canLeave = () => info().mesh ? !!info().shared : member();
    return <section class="workspace-hosts">
      <div class="workspace-host-heading">
        <h3>{t("工作区主机", "Workspace hosts")}</h3>
        <div class="detail-actions">
          <Show when={canLeave()}>
            <button type="button" onClick={() => p.show({
              title: t("退出工作区", "Leave workspace"), fields: [], confirm: t("退出", "Leave"),
              submit: async () => { await api("workspace/membership", "DELETE"); await changed(); },
            })}>{t("退出工作区", "Leave workspace")}</button>
          </Show>
          <Show when={canJoin()}>
            <button type="button" onClick={() => setDialog("join")}><Link2 size={14} />{t("加入工作区", "Join workspace")}</button>
          </Show>
          <Show when={canInvite()}>
            <button type="button" onClick={() => setDialog("invite")}><QrCode size={14} />{t("邀请主机", "Invite host")}</button>
          </Show>
        </div>
      </div>
      <ul class="workspace-host-list">
        <For each={info().hosts}>{(host) => (
          <li>
            <span>
              <strong>{host.name}</strong>
              <small>{hostStatusLabel(host, info().hostId)}<Show when={connectionLabel(host)}>{(label) => <> · {label()}</>}</Show></small>
            </span>
            <Show when={canInvite() || host.id === info().hostId}>
              <div class="workspace-host-actions">
                <button type="button" aria-label={t(`改名 ${host.name}`, `Rename ${host.name}`)}
                  onClick={() => rename(host)}>{t("改名", "Rename")}</button>
                <Show when={host.id !== info().hostId}>
                  <button type="button" class="danger-text" onClick={() => p.show({
                    title: t("移除工作区主机", "Remove workspace host") + " · " + host.name, fields: [],
                    confirm: t("移除", "Remove"),
                    submit: async () => { await api(`workspace/hosts/${host.id}`, "DELETE"); await changed(); },
                  })}>{t("移除", "Remove")}</button>
                </Show>
              </div>
            </Show>
          </li>
        )}</For>
      </ul>
      <Show when={dialog() === "invite"}><InviteHost close={() => setDialog(undefined)} /></Show>
      <Show when={dialog() === "join"}><JoinWorkspace close={() => setDialog(undefined)} joined={() => {
        setDialog(undefined);
        void changed().catch(p.w.report);
      }} /></Show>
    </section>;
  }}</Show>;
}
