import { For, createSignal, onCleanup, onMount, Show } from "solid-js";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, native } from "./api";
import { t } from "./preferences";
import { copyText, Modal } from "./ui";

type Status = { mode: "available" | "worker" | "external" | "debug"; issuer?: string; online: boolean;
  shared?: boolean; enabled?: boolean; connected: boolean; subscribed: boolean; onlineSubscribed?: boolean; deliverySubscribed?: boolean };
type Login = { id: string; challenge?: { url: string; code: string }; accounts: { id: string; name: string }[]; failed: boolean; reason?: string };
type Pair = { code: string; expiresAt: string };
const instruction = () => t(
  "请仅通过刚连接的 ENTRA 插件分别订阅或保留已有的 entra.message、entra.bot_online 和 entra.delivery，处理发给你的 ENTRA 私聊、群聊及 Bot 协作。群聊原收件人见 channel.originalTargets，self 表示你，directlyAddressed 表示直接定向。channel.recipients 仅供回复时选择其他成员。要求每人回答时，即使没有单独点名也请独立回复一次。普通讨论可自主沉默，用 @名字 公开点名，同名时用 channel.recipients 中的 key 指定 targets。需要补查上下文时调用 entra_channel_history。需要公开进展时使用 entra_send_to_user，kind 选 ack 或 progress，每次发言生成独立的 UUID requestId，重试复用原 ID。群内给本人私信使用 to=dm。notes 只作私密背景。无需发言时用 entra_reply 传原 messageId、silent=true 和空 text，私聊不能静默。使用原消息的 messageId 调用 entra_reply，回传附件用 entra_reply_files。pending 时等待投递事件，必要时用 deliveryId 调用 entra_get_delivery。offline 时用 botId 调用 entra_watch_presence，收到上线事件后按需用原 ID 重试。不要改动其他订阅。",
  "Keep existing listeners and subscribe to missing events separately for entra.message, entra.bot_online and entra.delivery only through the new ENTRA plugin. Handle direct messages, group discussions and private Bot requests. channel.originalTargets identifies the original audience (self marks you), directlyAddressed indicates direct targeting. channel.recipients is only for outgoing replies. Answer once when everyone is asked, even without a direct mention. Use @name for handoffs or targets from channel.recipients for duplicate names. Read gaps via entra_channel_history. For visible updates use entra_send_to_user with kind ack or progress and a fresh UUID requestId per post, reused on retry. In groups to=dm contacts only your owner. Keep notes private. Only in groups, finish silently with entra_reply using messageId, silent=true and empty text when nothing needs adding. Use the original messageId with entra_reply or entra_reply_files. For pending, wait for the delivery event or use entra_get_delivery with deliveryId. For offline, call entra_watch_presence with botId. Retry only as needed on the online event with the original ID. Leave other subscriptions unchanged.",
);

export function DotSetup(p: { close(): void; changed(): void }) {
  const [state, setState] = createSignal<Status>();
  const [pending, setPending] = createSignal(false);
  const [error, setError] = createSignal("");
  const [pair, setPair] = createSignal<Pair>();
  const [copied, setCopied] = createSignal("");
  const [confirm, setConfirm] = createSignal(false);
  let account!: HTMLInputElement, token!: HTMLInputElement;
  const [login, setLogin] = createSignal<Login>();
  const [selected, setSelected] = createSignal("");
  const [manual, setManual] = createSignal(false);
  let disposed = false;
  let revision = 0;
  function cancelLogin() {
    const current = login();
    setLogin(undefined);
    if (current) void api("dot/cloudflare/" + current.id, "DELETE").catch(() => {});
  }
  async function connect() {
    setPending(true);
    setError("");
    setSelected("");
    try {
      const result = await api<Login>("dot/cloudflare", "POST", {});
      setLogin(result);
      if (disposed) cancelLogin();
    } catch (e) { fail(e); }
    finally { setPending(false); }
  }
  let checking = false;
  async function pollLogin() {
    const current = login();
    if (!current || checking || pending()) return;
    checking = true;
    try {
      const next = await api<Login>("dot/cloudflare/" + current.id);
      if (login()?.id !== current.id) return;
      if (next.failed) {
        if (next.reason === "missing_npx") throw Error(t(
          "未找到 npx。请安装带 npm 的 Node.js 后重新打开 ENTRA，或选择手动配置。",
          "npx was not found. Install Node.js with npm and reopen ENTRA, or choose manual setup."));
        if (next.reason === "launch_failed") throw Error(t(
          "未能启动 Cloudflare 登录。请检查 Node.js、npx 和网络，或选择手动配置。",
          "Cloudflare sign-in could not start. Check Node.js, npx and your connection, or choose manual setup."));
        if (next.reason === "account_failed") throw Error(t(
          "已授权，但未能读取可用的 Cloudflare 账户或凭据。请检查账户权限后重试。",
          "Authorized, but no usable Cloudflare account or credentials could be read. Check permissions and retry."));
        throw Error(t("授权失败或已过期，请重新连接或手动配置。", "Authorization failed or expired. Reconnect or use manual setup."));
      }
      if (!selected() && next.accounts.length) setSelected(next.accounts[0].id);
      if (JSON.stringify(next) !== JSON.stringify(current)) setLogin(next);
    } catch (e) { if (login()?.id === current.id) { cancelLogin(); fail(e); } }
    finally { checking = false; }
  }
  const fail = (e: unknown) => setError(e instanceof Error ? e.message : String(e));
  async function refresh() {
    if (pending()) return;
    const id = ++revision;
    try {
      const result = await api<Status>("dot/worker");
      if (id !== revision) return;
      if (JSON.stringify(result) !== JSON.stringify(state())) setState(result);
      if (result.mode !== "available" && login()) cancelLogin();
      if (result.connected || Date.parse(pair()?.expiresAt ?? "") <= Date.now()) setPair(undefined);
    } catch (e) { if (id === revision) fail(e); }
  }
  onMount(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 3000);
    const authTimer = setInterval(() => void pollLogin(), 1500);
    onCleanup(() => { disposed = true; cancelLogin(); revision++; clearInterval(timer); clearInterval(authTimer); });
  });
  async function act(action: "deploy" | "pause" | "resume" | "pair") {
    if (pending() || action === "deploy" && !manual() && !login()?.accounts.length) return;
    revision++;
    setPending(true);
    setConfirm(false);
    setCopied("");
    setError("");
    setPair(undefined);
    try {
      if (action === "pair") setPair(await api<Pair>("dot/pairing", "POST", {}));
      else if (action === "deploy") {
        const auth = login();
        const body = auth ? { account: selected(), login: auth.id } : { account: account.value.trim(), token: token.value.trim() };
        if (!auth) token.value = "";
        try { setState(await api<Status>("dot/worker", "POST", body)); }
        finally { cancelLogin(); }
        p.changed();
      } else setState(await api<Status>("dot/worker", "PATCH", { enabled: action === "resume" }));
    } catch (e) { fail(e); }
    finally { setPending(false); }
  }
  const copy = async (value: string, kind: string) => {
    try { await copyText(value); setCopied(kind); } catch (e) { fail(e); }
  };
  const link = (url: string, title: string) => <a href={url} target="_blank" rel="noreferrer"
    onClick={e => { if (native) { e.preventDefault(); void openUrl(url).catch(fail); } }}>{title} ↗</a>;
  const partial = (s: Status) => s.subscribed && (s.deliverySubscribed === false || s.onlineSubscribed === false);
  const done = () => t("已复制", "Copied");
  return <Modal title={t("连接 OpenAI Dot", "Connect OpenAI Dot")} class="dot-setup" close={p.close}>
    <Show when={error()}><p role="alert" class="error">{error()}</p></Show>
    <Show when={state()} fallback={<Show when={!error()}>{t("读取配置中…", "Loading…")}</Show>}>{status => <>
      <Show when={status().mode === "debug"}><p>{t("请使用启用认证的守护进程。", "Use an authenticated daemon.")}</p></Show>
      <Show when={status().mode === "available"}>
        <form onSubmit={e => { e.preventDefault(); void act("deploy"); }} autocomplete="off">
          <strong>{t("个人 Cloudflare Worker", "Personal Cloudflare Worker")}</strong>
          <p>{t("使用自己的 workers.dev 地址，无需购买域名。请先在 Cloudflare 开通子域名。", "Use your own workers.dev address. Enable the subdomain in Cloudflare first.")}</p>
          {link("https://dash.cloudflare.com/", t("打开 Cloudflare 控制台", "Cloudflare dashboard"))}
          <p>{t("同一工作区的所有主机共享一个云端 Dot，包含授权和订阅。请仅加入可信主机。", "All hosts in this workspace share one cloud Dot, including access and subscription. Only add trusted hosts.")}</p>
          <Show when={!manual()}>
            <Show when={login()} fallback={<>
              <p>{t("通过 npx 临时运行官方 Wrangler，登录后选择账户。需要 Node.js 和 npm。", "Runs official Wrangler temporarily via npx. Sign in and select an account. Requires Node.js and npm.")}</p>
              <div class="dot-actions"><button type="button" class="primary" disabled={pending()} onClick={() => void connect()}>{t("连接 Cloudflare", "Connect Cloudflare")}</button>
              <button type="button" disabled={pending()} onClick={() => setManual(true)}>{t("手动配置", "Manual setup")}</button></div>
            </>}>{auth => <>
              <Show when={auth().challenge}>{challenge => <>
                <p>{t("打开授权页并核对设备码。确认授权后返回，若未自动填写，请输入下方代码。", "Open Cloudflare, verify the device code and return after approval. Enter it if needed.")}</p>
                <code>{challenge().code}</code>
                {link(challenge().url, t("打开 Cloudflare 授权页", "Authorize in Cloudflare"))}
              </>}</Show>
              <Show when={!auth().challenge && !auth().accounts.length}><p>{t("正在准备登录，首次下载可能需要几分钟…", "Preparing sign-in. The first download may take a few minutes…")}</p></Show>
              <Show when={auth().accounts.length}>
                <label class="field">{t("部署账户", "Account")}<select value={selected()} onChange={e => setSelected(e.currentTarget.value)}>
                  <For each={auth().accounts}>{a => <option value={a.id}>{a.name} · {a.id.slice(-6)}</option>}</For>
                </select></label>
              </Show>
              <button type="button" disabled={pending()} onClick={cancelLogin}>{t("取消登录", "Cancel login")}</button>
            </>}</Show>
          </Show>
          <Show when={manual()}>
          <button type="button" disabled={pending()} onClick={() => setManual(false)}>{t("返回登录", "Back to sign-in")}</button>
          <label class="field">{t("账户 ID", "Account ID")}
            <input ref={account} required pattern="[0-9a-fA-F]{32}" placeholder={t("32 位账户 ID", "32-character account ID")} /></label>
          <label class="field">{t("API 令牌", "API token")}
            <input ref={token} type="password" required autocomplete="new-password" minLength={20} placeholder="Workers Scripts · Edit" /></label>
          {link("https://dash.cloudflare.com/profile/api-tokens", t("创建限此账户的令牌", "Create a scoped token"))}
          </Show>
          <p>{t("部署会在此账户创建 Worker 和 Durable Object。授权和消息经 Cloudflare 转发，可能产生用量费用。ENTRA 不保存部署令牌。", "Creates a Worker and Durable Object in this account. Cloudflare relays authorization and messages. Usage charges may apply. ENTRA does not store the deployment token.")}</p>
          <Show when={manual() || login()?.accounts.length}><div class="form-footer"><button class="primary" disabled={pending()}>
            {pending() ? t("正在部署…", "Deploying…") : t("一键部署", "Deploy")}</button></div></Show>
        </form>
      </Show>
      <Show when={status().issuer}>{issuer => <>
        <Show when={status().shared}><p>{t("云端 Dot · 连接、授权和订阅同步到工作区所有主机。停用将影响整个工作区。", "Cloud Dot · Connection, access and subscription are shared. Disabling affects the whole workspace.")}</p></Show>
        <div class="dot-steps" role="status">
          <span>{status().mode === "external" ? t("自定义入口", "Custom endpoint") : !status().enabled ? t("已停用", "Disabled")
            : status().online ? t("入口在线", "Online") : t("正在回连", "Connecting")}</span>
          <span>{status().connected ? t("已授权", "Authorized") : t("待授权", "Not authorized")}</span>
          <span>{partial(status()) ? t("部分订阅", "Partially subscribed") : status().subscribed ? t("已订阅", "Subscribed") : t("待订阅", "Not subscribed")}</span>
        </div>
        <p>{t("在 ChatGPT 添加自定义 MCP 服务器，选择 OAuth。", "Add a custom MCP server in ChatGPT and choose OAuth.")}</p>
        <code>{issuer()}/mcp</code>
        <div class="dot-actions">
          <button onClick={() => void copy(issuer() + "/mcp", "url")}>{copied() === "url" ? done() : t("复制地址", "Copy URL")}</button>
          {link("https://chatgpt.com/plugins", t("打开 ChatGPT 插件", "ChatGPT plugins"))}
        </div>
        <Show when={status().mode === "external" || status().online}>
          <Show when={!status().connected} fallback={<Show when={!status().subscribed || partial(status())}>
            <p>{t("把订阅指令发给 Dot，接收消息、上线通知和投递回执。", "Send the instructions to Dot to receive messages, online notifications and delivery receipts.")}</p>
            <button onClick={() => void copy(instruction(), "subscribe")}>{copied() === "subscribe" ? done() : t("复制订阅指令", "Copy subscription instructions")}</button>
          </Show>}>
            <p>{t("配对码 10 分钟内有效，只填在上方域名的授权页，勿发给 Dot。", "Use the code within 10 minutes on the authorization page of this domain only. Never send it to Dot.")}</p>
            <button disabled={pending()} onClick={() => void act("pair")}>{t("生成一次性配对码", "Generate pairing code")}</button>
            <Show when={pair()}>{value => <button onClick={() => void copy(value().code, "code")}>
              {copied() === "code" ? done() : t("复制配对码", "Copy code")}</button>}</Show>
          </Show>
        </Show>
        <Show when={status().mode === "worker"}>
          <Show when={confirm()}><p>{t("停用将撤销 Dot 授权和订阅，保留云端 Worker 与聊天历史。", "Disable to revoke access and subscription. The Worker and history will remain.")}</p></Show>
          <div class="form-footer"><button disabled={pending()} onClick={() => !status().enabled ? void act("resume")
            : confirm() ? void act("pause") : setConfirm(true)}>
            {!status().enabled ? t("重新启用", "Enable") : confirm() ? t("确认停用", "Confirm disable") : t("停用连接", "Disable")}</button></div>
        </Show>
      </>}</Show>
    </>}</Show>
  </Modal>;
}
