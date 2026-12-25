import { GitHubOperationSchema, groupBotIdentities, parseWorkspaceItemId, supportsConnectorCapability,
  type ConnectorAccount, type ConnectorBotInfo, type ConnectorGrant,
  type ConnectorRuntime, type ConnectorSettings } from "@entra/contracts";
import { cloudReasonLabel, hostScopeLabel } from "./cloud-identity";
import { createSignal, For, Show } from "solid-js";
import { openUrl } from "@tauri-apps/plugin-opener";
import { GitHubAutomation } from "./github-connector";
import { RepositoryGrant } from "./repository-grant";
import { api, native } from "./api";
import { ConnectorMark, connectorNames as names, ConnectorSignIn, type DesktopConnector } from "./connector-sign-in";
import { ArrowLeft, Check, ChevronRight, Pencil, Plus, Search, Settings, X } from "./icons";
import { t } from "./preferences";
import { RuntimeIcon } from "./runtime-display";
import { PermissionTable, type WritePolicy } from "./permission-table";
import { Select } from "./select";
import { IconButton, Modal, options, textField } from "./ui";
import { agentName, path, Read, type ManagementProps } from "./workbench";

const kinds = ["github", "gmail"] as const;
const apps = {
  github: { zh: "代码、Issue、PR 评审与自动化", en: "Code, issues, PR reviews and automation" },
  gmail: { zh: "搜索、阅读和发送 Gmail 邮件", en: "Search, read and send Gmail messages" },
};
const subtitle = (kind: DesktopConnector) => t(apps[kind].zh, apps[kind].en);
const accountsOf = (settings: ConnectorSettings, kind: DesktopConnector) => settings.accounts.filter((a) => a.kind === kind);
const connectedCount = (accounts: ConnectorAccount[]) => accounts.filter((a) => !a.needsSignIn).length;

const runtimes: { id: ConnectorRuntime; name: string }[] = [
  { id: "codex-app-server", name: "Codex" }, { id: "grok-acp", name: "Grok Build" },
];
type BotAccess = ConnectorGrant["access"] | "auto";
function botAccess(grant?: ConnectorGrant): BotAccess {
  return grant?.access === "write" ? grant.autoApproveWrites ? "auto" : "write" : "read";
}
function permissionLabel(account: ConnectorAccount, access: BotAccess) {
  if (access === "read") return t("只读", "Read only");
  if (account.kind === "gmail") return access === "auto"
    ? t("发送邮件 · 免审批", "Send email · no approval")
    : t("发送邮件 · 每次审批", "Send email · ask every time");
  return access === "auto" ? t("读写 · 免审批", "Read and write · no approval")
    : t("读写 · 每次审批", "Read and write · ask every time");
}

type GrantEditor = { account: ConnectorAccount; bot: boolean; grant?: ConnectorGrant; choices: { value: string; label: string; group?: string }[] };
type ResolvedConnectorBot = ConnectorBotInfo & { hostId?: string; hostName?: string; isLocal: boolean };

function MailGrant(p: GrantEditor & { close(): void; changed(): void }) {
  const [agent, setAgent] = createSignal(p.grant?.agentId ?? p.choices[0]?.value);
  const [mode, setMode] = createSignal<WritePolicy>(!p.account.canWrite || p.grant?.access !== "write"
    ? "deny" : p.grant.autoApproveWrites ? "auto" : "ask");
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal("");
  async function save() {
    if (saving() || !agent()) return;
    setSaving(true);
    try {
      await api("connectors/grants", "PATCH", { connectionId: p.account.id, agentId: agent(),
        access: mode() === "deny" ? "read" : "write", autoApproveWrites: mode() === "auto" || undefined, repositories: [] });
      p.changed();
      p.close();
    } catch (reason) { setError(String(reason)); setSaving(false); }
  }
  return <Modal class="repo-dialog mail-grant" title={p.grant ? t("编辑 Bot 权限", "Edit Bot access") : t("授权 Bot", "Grant Bot access")} close={p.close}>
    <div class="repo-toolbar">
      <strong>{p.account.label}</strong>
      <Select label="Bot" options={p.choices} disabled={!!p.grant} value={agent()} change={setAgent} />
    </div>
    <small class="muted">{t("授权后，Bot 可搜索和阅读邮件。下方仅设置发送权限。",
      "The Bot can search and read mail. Choose whether it can send messages.")}</small>
    <PermissionTable name={p.account.label} operations={["send"]} label={() => t("发送邮件", "Send email")}
      value={mode} change={(_, value) => setMode(value)}
      restriction={() => p.account.canWrite ? "" : t("账号只读", "Read-only account")} />
    <Show when={mode() === "auto"}><small class="muted">{t("Bot 可直接向任意收件人发送邮件。", "The Bot can send mail to any recipient without approval.")}</small></Show>
    <Show when={error()}><p class="error" role="alert">{error()}</p></Show>
    <button class="primary" disabled={!agent() || saving()} onClick={() => void save()}>{t("保存","Save")}</button>
  </Modal>;
}

function grantSummary(account: ConnectorAccount, grant: ConnectorGrant) {
  if (!grant.githubAccess || grant.access === "read") return permissionLabel(account, botAccess(grant));
  const count = grant.githubAccess.reduce((total, rule) =>
    total + GitHubOperationSchema.options.filter(op => rule[op] === "auto").length, 0);
  return count ? t(count + " 项操作免审批", count + " operations without approval") : t("写入需审批", "Ask before writing");
}

export function ConnectorsPage(p: ManagementProps) {
  const [query, setQuery] = createSignal("");
  const [connectedOnly, setConnectedOnly] = createSignal(false);
  const [signIn, setSignIn] = createSignal<{
    kind: DesktopConnector; another: boolean; account?: ConnectorAccount;
  }>();
  const accountBots = (data: ConnectorSettings, id: string, includeAllHosts = false): ResolvedConnectorBot[] => {
    const localHost = data.selfHost;
    const local: ResolvedConnectorBot[] = (data.localBots ?? p.w.agents().filter(bot => !bot.id.includes("~"))).map(bot => ({
      id: bot.id, name: bot.name, providerId: bot.providerId,
      cloudIdentity: bot.cloudIdentity ?? undefined,
      connectorCapabilities: bot.connectorCapabilities,
      hostId: localHost?.id, hostName: localHost?.name, isLocal: true,
    }));
    const remote = (data.connectorHosts ?? [])
      .filter(host => includeAllHosts || host.accounts.includes(id))
      .flatMap(host => host.bots.map(bot => ({
        ...bot, hostId: host.id, hostName: host.name, isLocal: false,
      })));
    return [...local, ...remote];
  };
  const resolveGrantBot = (allBots: ResolvedConnectorBot[], agentId: string): ResolvedConnectorBot => {
    const found = allBots.find(bot => bot.id === agentId);
    if (found) return found;
    const parsed = parseWorkspaceItemId(agentId);
    return {
      id: agentId, name: agentName(p.w, agentId),
      hostId: parsed?.hostId, hostName: parsed ? p.w.hostFor(agentId)?.name : undefined, isLocal: !parsed,
    };
  };
  const grantChoices = (data: ConnectorSettings, account: ConnectorAccount, grant?: ConnectorGrant) => {
    const eligible = grant
      ? [resolveGrantBot(accountBots(data, account.id, true), grant.agentId)]
      : accountBots(data, account.id).filter(bot =>
          supportsConnectorCapability(bot, account.kind) &&
          !data.grants.some(g => g.connectionId === account.id && g.agentId === bot.id));
    return groupBotIdentities(eligible).flatMap(group => {
      if (group.identity.kind === "cloud_verified") {
        const header = [
          group.items[0]!.name,
          t("已核验云端主体", "Verified cloud identity"),
          group.identity.accountLabel,
        ].filter(Boolean).join(" · ");
        return group.items.map(bot => ({
          value: bot.id,
          label: bot.name + " · " + hostScopeLabel(bot.hostName, bot.isLocal),
          group: header,
        }));
      }
      return group.items.map(bot => ({
        value: bot.id,
        label: group.identity.kind === "cloud_unverified"
          ? bot.name + " · " + hostScopeLabel(bot.hostName, bot.isLocal) + " · " + t("待核验", "Unverified")
          : bot.isLocal ? bot.name : bot.name + " · " + hostScopeLabel(bot.hostName, false),
      }));
    });
  };
  const available = (data: ConnectorSettings, kind: DesktopConnector) => data.availableAccounts?.filter(a => a.kind === kind) ?? [];
  function joinAccount(account: ConnectorAccount) {
    p.act(async () => {
      await api(resource + "/accounts/" + account.id + "/join", "POST", {});
      changed();
    });
  }
  function confirmChange(title: string, path: string, method: "PATCH" | "POST", body: object) {
    p.show({ title, confirm: t("确认", "Confirm"), fields: [],
      submit: async () => { await api(resource + path, method, body); changed(); } });
  }
  const changed = () => p.w.changed();
  const resource = "connectors";
  const selected = () => kinds.find(kind => kind === p.recordId);

  function connect(settings: ConnectorSettings, kind: DesktopConnector, account?: ConnectorAccount) {
    setSignIn({ kind, account,
      another: !account && accountsOf(settings, kind).length > 0 });
  }

  function useToken() {
    setSignIn(undefined);
    p.show({
      title: t("连接 GitHub", "Connect GitHub"),
      fields: [{ ...textField("token", t("细粒度访问令牌", "Fine-grained access token")), type: "password" },
        options<"read" | "write">("access", t("账号权限", "Account access"), ["read", "write"],
          value => value === "write" ? t("读写", "Read and write") : t("只读", "Read only"), "read")],
      confirm: t("连接", "Connect"),
      submit: async ({ token, access }) => {
        await api(resource + "/github/token", "POST", { token, write: access === "write" });
        changed();
      },
    });
  }

  function rename(account: ConnectorAccount) {
    p.show({
      title: t("编辑账号标签", "Edit account label"),
      fields: [{ ...textField("nickname", t("账号标签", "Account label"), account.nickname), optional: true }],
      submit: async ({ nickname }) => {
        await api(resource + "/accounts/" + account.id, "PATCH", { nickname: nickname.trim() || null });
        changed();
      },
    });
  }

  function configureGitHubRelay() {
    p.show({
      title: t("配置自己的 GitHub App", "Configure your GitHub App"),
      fields: [
        textField("clientId", t("客户端 ID", "Client ID")),
        textField("githubSlug", t("应用标识（不含 @）", "App slug (without @)")),
        textField("githubRelayUrl", t("自己的 Worker 地址（https://…workers.dev）", "Your Worker URL (https://…workers.dev)")),
      ],
      submit: async ({ clientId, githubSlug, githubRelayUrl }) => {
        await api(resource + "/oauth/github", "PATCH", { clientId, githubSlug, githubRelayUrl });
        changed();
      },
    });
  }

  function configureOAuth(kind: DesktopConnector, resume = false) {
    const account = signIn()?.account;
    setSignIn(undefined);
    p.show({
      title: t("配置 " + names[kind] + " OAuth", "Configure " + names[kind] + " OAuth"),
      fields: [
        textField("clientId", t("客户端 ID", "Client ID")),
        { ...textField("secret", t("客户端密钥", "Client secret")), type: "password", optional: kind === "github" },
      ],
      submit: async ({ clientId, secret }) => {
        const settings = await api<ConnectorSettings>(resource + "/oauth/" + kind, "PATCH", {
          clientId, secret: secret || undefined,
        });
        changed();
        if (resume) connect(settings, kind, account);
      },
    });
  }

  const [editing, setEditing] = createSignal<GrantEditor>();
  function editGrant(data: ConnectorSettings, account: ConnectorAccount, bot: boolean, grant?: ConnectorGrant) {
    setEditing({ account, bot, grant, choices: grantChoices(data, account, grant) });
  }

  function confirmRemove(title: string, path: string) {
    p.show({ title, confirm: t("确认", "Confirm"), fields: [],
      submit: async () => { await api(path, "DELETE"); changed(); } });
  }

  function catalog(settings: () => ConnectorSettings) {
    const total = () => connectedCount(settings().accounts.filter(a => a.kind !== "outlook"));
    const matches = () => kinds.filter((kind) => {
      const accounts = accountsOf(settings(), kind);
      if (connectedOnly() && !connectedCount(accounts)) return false;
      return [names[kind], subtitle(kind), ...accounts.flatMap((a) => [a.label, a.nickname ?? ""])]
        .some((value) => value.toLowerCase().includes(query().trim().toLowerCase()));
    });
    return <>
      <div class="connector-heading">
        <h1>{t("连接器", "Connectors")}</h1>
        <Show when={total() || connectedOnly()}>
          <button type="button" aria-pressed={connectedOnly()} onClick={() => setConnectedOnly(!connectedOnly())}>
            <Check size={14} />{t("已连接 " + total() + " 个账号", total() === 1 ? "1 account connected" : total() + " accounts connected")}
          </button>
        </Show>
      </div>
      <div class="connector-search">
        <Search size={16} aria-hidden="true" />
        <input type="search" value={query()} onInput={(e) => setQuery(e.currentTarget.value)}
          placeholder={t("搜索应用或账号", "Search apps or accounts")} aria-label={t("搜索应用或账号", "Search apps or accounts")} />
        <Show when={query()}><IconButton icon={X} label={t("清空搜索", "Clear search")} onClick={() => setQuery("")} /></Show>
      </div>
      <section class="connector-catalog" aria-label={t("连接器目录", "Connector catalog")}>
        <h2>{connectedOnly() ? t("已连接的应用", "Connected apps") : t("应用", "Apps")}</h2>
        <For each={matches()} fallback={
          <p class="connector-empty">{t("未找到匹配的应用或账号", "No matching apps or accounts")}</p>
        }>{(kind) => {
          const accounts = () => accountsOf(settings(), kind);
          const count = () => connectedCount(accounts());
          return <div class="connector-row">
            <a class="connector-entry" href={path("connectors", kind)}>
              <ConnectorMark kind={kind} />
              <span>
                <strong>{names[kind]}</strong>
                <small>{subtitle(kind)}</small>
                <Show when={count()}><span class="connector-status">
                  <Check size={13} />{t("已连接 " + count() + " 个账号", count() === 1 ? "1 account connected" : count() + " accounts connected")}
                </span></Show>
                <Show when={available(settings(), kind).length}><small>{t("工作区可加入", "Available in workspace")}</small></Show>
                <Show when={accounts().some((a) => a.needsSignIn)}>
                  <small>{t("需要重新登录", "Sign-in required")}</small>
                </Show>
              </span>
            </a>
            <Show when={accounts().length || available(settings(), kind).length} fallback={
              <button type="button" aria-label={t("连接 " + names[kind], "Connect " + names[kind])}
                onClick={() => connect(settings(), kind)}>{t("连接", "Connect")}</button>
            }>
              <a class="connector-manage" href={path("connectors", kind)} aria-label={t("管理 " + names[kind], "Manage " + names[kind])}>
                {t("管理", "Manage")}<ChevronRight size={14} />
              </a>
            </Show>
          </div>;
        }}</For>
      </section>
      <Show when={!query() && !connectedOnly()}>
        <For each={settings().accounts.filter(a => a.kind === "outlook")}>{account =>
          <div class="connector-account-line">
            <div class="library-copy">
              <small>Outlook ({t("已停用", "Retired")}) · {account.label}</small>
              <small>{t("Microsoft 授权状态未知，请前往对应账号撤权。", "Microsoft access is unverified. Revoke it separately.")}</small>
              <div class="connector-actions">
                <For each={[
                  ["https://account.live.com/consent/Manage", t("个人账号撤权", "Personal account")],
                  ["https://myapps.microsoft.com/", t("工作或学校账号撤权", "Work or school account")],
                ] as const}>{([url, label]) =>
                  <a href={url} target="_blank" rel="noopener noreferrer" onClick={e => {
                    if (native) { e.preventDefault(); void openUrl(url).catch(p.w.report); }
                  }}>{label} ↗</a>}
                </For>
              </div>
            </div>
            <button type="button" onClick={() => confirmRemove(
              t("清除本机保存的 " + account.label + " 凭据？Microsoft 端的授权需另行撤销。", "Remove saved credentials for " + account.label + " here? Revoke Microsoft access separately."),
              resource + "/accounts/" + account.id)}>{t("断开旧账号", "Disconnect legacy account")}</button>
          </div>}
        </For>
        <section class="connector-runtime" aria-label={t("运行时自带连接器", "Runtime connectors")}>
          <h2>{t("运行时自带连接器", "Runtime connectors")}</h2>
          <Show when={settings().nativeAsk} fallback={
          <For each={runtimes}>{({ id, name }) => {
            const disabled = () => settings().nativeDisabled.includes(id);
            return <div class="connector-runtime-row">
              <RuntimeIcon kind={id} size={19} />
              <strong>{name}</strong>
              <button type="button" role="switch" aria-checked={!disabled()} aria-label={name + t(" 自带连接器", " connectors")}
                disabled={p.busy} onClick={() => p.act(async () => {
                  await api(resource + "/runtimes/" + id, "PATCH", { disabled: !disabled() });
                  changed();
                })}>
                {disabled() ? t("已关闭", "Off") : t("已开启", "On")}
                <span class="connector-toggle" aria-hidden="true" />
              </button>
            </div>;
          }}</For>}>
            <p>{t("默认免审批，所有使用该运行时的 Bot 都能通过其自带账号直接写入。此设置独立于上方账号授权，在下次打开或恢复会话时生效。",
              "By default all Bots using this runtime can write through its own accounts without approval. This is separate from ENTRA grants and applies on session start or resume.")}</p>
            <PermissionTable name={t("运行时自带连接器", "Runtime connectors")} heading={t("运行时","Runtime")}
              operations={runtimes.map(runtime => runtime.id)} label={id => runtimes.find(runtime => runtime.id === id)!.name}
              value={id => settings().nativeDisabled.includes(id) ? "deny" : settings().nativeAsk?.includes(id) ? "ask" : "auto"}
              restriction={() => ""} disabled={p.busy}
              change={(id, policy) => p.act(async () => {
                try {
                  await api(resource + "/runtimes/" + id, "PATCH", { disabled: policy === "deny", ask: policy === "ask" });
                } finally { changed(); }
              })} />
          </Show>
        </section>
      </Show>
    </>;
  }

  return <div class="connector-page">
    <Read source={p.w.revision} load={() => api<ConnectorSettings>(resource)}
      missingEndpoint={t("请更新本机守护进程以管理连接器。", "Update the local daemon to manage connectors.")}>
      {(settings) => <>
      <Show when={selected()} fallback={catalog(settings)}>{(kind) => {
        const accounts = () => accountsOf(settings(), kind());
        return <section class="connector-detail" aria-label={names[kind()]}>
          <a class="connector-back" href="#connectors"><ArrowLeft size={16} aria-hidden="true" />
            {t("所有连接器", "All connectors")}
          </a>
          <button class="connector-back-mobile" type="button" aria-label={t("返回连接器目录", "Back to connectors")}
            onClick={() => { location.hash = "#connectors"; }}><ArrowLeft size={17} />{t("连接器", "Connectors")}</button>
          <header class="connector-detail-heading">
            <ConnectorMark kind={kind()} />
            <div>
              <h1>{names[kind()]}</h1>
              <p>{subtitle(kind())}</p>
            </div>
          </header>
          <Show when={kind() === "github" && !settings().signInAvailable.github && !available(settings(), "github").length}>
            <div class="library-copy">
              <small>{t("工作区首次使用时配置 GitHub App，之后可在浏览器登录。也可使用个人令牌直连 GitHub。",
                "Set up a GitHub App once per workspace for browser sign-in, or connect directly with a personal token.")}</small>
            </div>
          </Show>
          <Show when={kind() === "github" && settings().github?.relayUrl && settings().github?.installUrl}>{url =>
            <div class="library-copy">
              <a href={url()} target="_blank" rel="noopener noreferrer" onClick={e => {
                if (native) { e.preventDefault(); void openUrl(url()).catch(p.w.report); }
              }}>{t("安装 GitHub App 并选择仓库 ↗", "Install GitHub App and select repositories ↗")}</a>
              <small>{t("自动化、Bot 身份和登录续期使用你的 Worker", "Your Worker handles events, bot identity and sign-in renewal")} · {settings().github?.relayUrl}</small>
            </div>}
          </Show>
          <Show when={settings().workspaceApplications?.includes(kind())}>
            <div class="library-copy"><small>{t("工作区已配置浏览器登录", "Browser sign-in is configured for this workspace")}</small></div>
          </Show>
          <div class="connector-accounts-heading">
            <h2>{t("账号与权限", "Accounts and access")}</h2>
            <button type="button" class="primary compact" onClick={() => connect(settings(), kind())}>
              <Plus size={15} aria-hidden="true" />
              {accounts().length ? t("添加另一个账号", "Add another account") : t("连接账号", "Connect account")}
            </button>
          </div>
          <For each={available(settings(), kind())}>{account =>
            <div class="connector-account">
              <div class="connector-account-line">
                <div class="library-copy">
                  <strong>{account.nickname || account.label}</strong>
                  <small>{t("已在工作区配置 · 加入后在本机加密保存凭据", "Configured in workspace · joining stores encrypted credentials locally")}</small>
                </div>
                <button class="primary compact" type="button" disabled={p.busy} onClick={() => joinAccount(account)}>
                  {t("加入连接器", "Join connector")}
                </button>
              </div>
            </div>}
          </For>
          <Show when={!accounts().length && !available(settings(), kind()).length}>
            <p class="connector-empty">{t("尚未连接账号", "No connected accounts")}</p>
          </Show>
          <For each={accounts()}>{(account) => {
            const allBots = () => accountBots(settings(), account.id, true);
            const candidates = () => grantChoices(settings(), account);
            const members = () => settings().connectorHosts?.filter(h => h.accounts.includes(account.id) || h.blocked.includes(account.id)) ?? [];
            const supportsApp = () => settings().github?.managedAccounts?.includes(account.id) ?? true;
            const grants = () => settings().grants.filter(({ connectionId }) => connectionId === account.id);
            const grantGroups = () => groupBotIdentities(grants().map(grant => {
              const bot = resolveGrantBot(allBots(), grant.agentId);
              return { ...bot, grant, bot };
            }));
            const renderGrant = (entry: { grant: ConnectorGrant; bot: ResolvedConnectorBot }, grouped: boolean) => {
              const { grant, bot } = entry;
              const canEdit = () => supportsConnectorCapability(bot, account.kind);
              const title = () => grouped
                ? hostScopeLabel(bot.hostName, bot.isLocal)
                : bot.providerId === "external-dot-mcp"
                  ? bot.name + " · " + hostScopeLabel(bot.hostName, bot.isLocal)
                  : bot.isLocal ? bot.name : bot.name + " · " + hostScopeLabel(bot.hostName, false);
              return <><div class="connector-account-line connector-grant">
                <div class="library-copy">
                  <div class="connector-identity">
                    <strong>{title()}</strong>
                    <Show when={!grouped && bot.providerId === "external-dot-mcp"}>
                      <span class="connector-badge connector-badge-unverified">{t("待核验", "Unverified")}</span>
                    </Show>
                  </div>
                  <small>{grantSummary(account, grant)}{grant.repositories.length ? " · " + grant.repositories.join(", ") : ""}</small>
                  <Show when={!grouped && bot.providerId === "external-dot-mcp"}>
                    <small>{cloudReasonLabel(bot.cloudIdentity?.reason)}</small>
                  </Show>
                  <Show when={!canEdit()}>
                    <small>{t(`无 ${names[kind()]} 工具能力 · 仅可查看和撤销`, `No ${names[kind()]} tool capability · view and revoke only`)}</small>
                  </Show>
                  <Show when={grant.githubMobile === "manage"}><small>{t("已共享给配对设备", "Shared with paired devices")}</small></Show>
                  <Show when={grant.githubIdentity === "bot"}><small>GitHub App [bot]</small></Show>
                  <Show when={grant.writeRepositories?.length}>
                    <small>{t("可写仓库 ", "Writable repositories ")}{grant.writeRepositories?.join(", ")}</small>
                  </Show>
                </div>
                <Show when={canEdit()}>
                  <button type="button" onClick={() => editGrant(settings(), account, supportsApp() && !!settings().github?.bot, grant)}>{t("编辑权限", "Edit access")}</button>
                </Show>
                <button type="button" onClick={() => grant.agentId.includes("~") ? confirmChange(t("撤销 Bot 权限", "Revoke Bot access"),
                  "/grants/revoke", "POST", { connectionId: account.id, agentId: grant.agentId }) : confirmRemove(t("撤销 Bot 权限", "Revoke Bot access"),
                  resource + "/grants/" + grant.connectionId + "/" + encodeURIComponent(grant.agentId))}>{t("撤销", "Revoke")}</button>
              </div>
                <Show when={account.kind === "github" && supportsApp() && settings().github}>{github =>
                  <GitHubAutomation github={github()} grant={grant} name={bot.name} changed={changed}
                    remove={id => confirmRemove(t("移除 GitHub 自动化", "Remove GitHub automation"), resource + "/github/rules/" + id)} />}
                </Show>
              </>;
            };
            return <div class="connector-account">
              <div class="connector-account-line">
                <div class="library-copy">
                  <div class="connector-identity">
                    <strong>{account.nickname || account.label}</strong>
                    <IconButton label={t("编辑账号标签", "Edit account label")} icon={Pencil} onClick={() => rename(account)} />
                  </div>
                  <Show when={account.nickname}><small>{account.label}</small></Show>
                  <small>{account.needsSignIn ? t("需要重新登录", "Sign-in required")
                    : account.canWrite ? account.kind === "gmail" ? t("可读取和发送邮件", "Read and send email") : t("可读写", "Read and write")
                    : t("只读 · 重新授权可开启写入", "Read only · reauthorize to enable writes")}</small>
                  <Show when={!grants().length}><small>{t("尚未授权 Bot", "No Bot access")}</small></Show>
                </div>
                <Show when={!account.needsSignIn}>
                  <button type="button" disabled={!candidates().length} onClick={() => editGrant(settings(), account, supportsApp() && !!settings().github?.bot)}>
                    {t("授权 Bot", "Grant Bot access")}
                  </button>
                </Show>
                <Show when={account.needsSignIn || settings().signInAvailable[kind()]}>
                  <button type="button" onClick={() => connect(settings(), kind(), account)}>
                    {account.needsSignIn ? t("重新登录", "Sign in again") : t("重新授权", "Reauthorize")}
                  </button>
                </Show>
                <Show when={members().length}>
                  <button type="button" onClick={() => confirmChange(t("仅在本机退出连接器？", "Leave connector on this computer?"),
                    "/accounts/" + account.id + "/leave", "POST", {})}>{t("本机退出", "Leave on this host")}</button>
                </Show>
                <button type="button" onClick={() => confirmRemove(members().length
                  ? t("在所有主机断开 " + account.label + "？", "Disconnect " + account.label + " on all hosts?")
                  : t("断开 " + account.label, "Disconnect " + account.label),
                  resource + "/accounts/" + account.id)}>{members().length ? t("全部断开", "Disconnect all") : t("断开连接", "Disconnect")}</button>
              </div>
              <Show when={members().length}>
                <details>
                  <summary>{t("工作区主机", "Workspace hosts")}</summary>
                  <For each={members()}>{host => {
                    const blocked = host.blocked.includes(account.id);
                    const action = blocked ? t("允许重新加入", "Allow rejoining") : t("撤销访问", "Revoke access");
                    return <div class="connector-account-line">
                      <div class="library-copy"><strong>{host.name}</strong>
                        <small>{blocked ? t("已撤销", "Revoked") : t("已加入", "Joined")}</small>
                      </div>
                      <button type="button" onClick={() => confirmChange(action + " · " + host.name,
                        "/accounts/" + account.id + "/hosts", "PATCH", { host: host.id, blocked: !blocked })}>{action}</button>
                    </div>;
                  }}</For>
                </details>
              </Show>
              <For each={grantGroups()}>{(group) =>
                <Show when={group.identity.kind === "cloud_verified" ? group.identity : undefined} fallback={
                  <For each={group.items}>{(entry) => renderGrant(entry, false)}</For>
                }>{(verified) => (
                  <div class="connector-grant-group">
                    <div class="connector-grant-group-head">
                      <strong>{group.items[0]!.bot.name}</strong>
                      <span class="connector-badge">{t("已核验云端主体", "Verified cloud identity")}</span>
                      <small>{[
                        verified().accountLabel,
                        account.label,
                        t(`${group.items.length} 台主机`, `${group.items.length} host${group.items.length === 1 ? "" : "s"}`),
                      ].filter(Boolean).join(" · ")}</small>
                    </div>
                    <For each={group.items}>{(entry) => renderGrant(entry, true)}</For>
                  </div>
                )}</Show>
              }</For>
            </div>;
          }}</For>
          <details class="connector-advanced">
            <summary><Settings size={16} />{t("连接设置", "Connection settings")}<ChevronRight size={15} /></summary>
            <Show when={kind() === "github"}>
              <p>{t("仅填写自己部署的地址。中转服务会接收登录令牌和仓库事件，私钥只保存在 Cloudflare。",
                "Use only your own Worker. It receives sign-in tokens and repository events. Store the signing key in Cloudflare.")}</p>
              <div class="connector-actions">
                <button type="button" onClick={configureGitHubRelay}>{t("配置 Cloudflare 中转", "Configure Cloudflare relay")}</button>
              </div>
            </Show>
            <p>{t("保存的应用参数（含客户端密钥）会加密同步到工作区内的电脑。每台电脑可自行选择加入账号。",
              "Saved app settings, including client secrets, sync over encrypted connections to workspace computers. Each computer chooses which accounts to join.")}</p>
            <p>{settings().signInAvailable[kind()]
              ? t("更换 OAuth 应用后，已连接的账号需要重新登录。", "Changing the OAuth app requires connected accounts to sign in again.")
              : t("工作区尚未配置 OAuth 应用。配置一次后即可通过浏览器登录。", "Set up OAuth once for this workspace to enable browser sign-in.")}</p>
            <div class="connector-actions">
              <button type="button" onClick={() => configureOAuth(kind())}>{t("配置 OAuth", "Configure OAuth")}</button>
              <Show when={settings().workspaceApplications?.includes(kind()) || (kind() === "github" && settings().github?.configuredLocally)}>
                <button type="button" onClick={() => confirmRemove(
                  t("清除 " + names[kind()] + " 应用配置？工作区内所有电脑都将恢复各自主机的默认设置。",
                    "Clear " + names[kind()] + " app settings? All workspace computers will revert to their host defaults."),
                  resource + "/oauth/" + kind())}>{t("清除应用配置", "Clear app settings")}</button>
              </Show>
              <Show when={kind() === "github"}>
                <Show when={!settings().github?.managedAccounts && settings().github?.installUrl}>{url =>
                  <a href={url()} target="_blank" rel="noopener noreferrer" onClick={e => {
                    if (native) { e.preventDefault(); void openUrl(url()).catch(p.w.report); }
                  }}>{t("管理 GitHub App 仓库", "Manage GitHub App repositories")}</a>}
                </Show>
                <button type="button" onClick={useToken}>{t("使用令牌", "Use token")}</button>
              </Show>
            </div>
          </details>
        </section>;
      }}</Show>
      <Show when={signIn()} keyed>{(request) => (
        <ConnectorSignIn {...request} configured={settings().signInAvailable[request.kind]}
          configure={() => configureOAuth(request.kind, true)}
          grant={account => {
            const data = settings();
            if (!grantChoices(data, account).length) return;
            return () => {
              setSignIn(undefined);
              editGrant(data, account, !!data.github?.bot && (data.github.managedAccounts?.includes(account.id) ?? true));
            };
          }}
          token={useToken} changed={changed} close={() => setSignIn(undefined)} />
      )}</Show>
      </>}
    </Read>
    <Show when={editing()} keyed>{value => {
      const Editor = value.account.kind === "github" ? RepositoryGrant : MailGrant;
      return <Editor {...value} close={() => setEditing(undefined)} changed={changed} />;
    }}</Show>
  </div>;
}
