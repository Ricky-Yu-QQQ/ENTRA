import { ConnectorKindSchema, type ConnectorAccount, type ConnectorGrant, type ConnectorKind,
  type ConnectorRuntime, type ConnectorSettings } from "@entra/contracts";
import { createSignal, For, Show } from "solid-js";
import { openUrl } from "@tauri-apps/plugin-opener";
import { GitHubAutomation, RepositoryPicker } from "./github-connector";
import { api, native } from "./api";
import { ConnectorMark, connectorNames as names, ConnectorSignIn } from "./connector-sign-in";
import { ArrowLeft, Check, ChevronRight, Pencil, Plus, Search, Settings, X } from "./icons";
import { t } from "./preferences";
import { RuntimeIcon } from "./runtime-display";
import { IconButton, options, textField } from "./ui";
import { agentName, path, Read, type ManagementProps } from "./workbench";

const apps = {
  github: { zh: "代码、Issue、PR 评审与自动化", en: "Code, issues, PR reviews and automation" },
  gmail: { zh: "搜索、阅读和发送 Gmail 邮件", en: "Search, read and send Gmail messages" },
  outlook: { zh: "搜索、阅读和发送 Outlook 邮件", en: "Search, read and send Outlook messages" },
};
const subtitle = (kind: ConnectorKind) => t(apps[kind].zh, apps[kind].en);
const accountsOf = (settings: ConnectorSettings, kind: ConnectorKind) => settings.accounts.filter((a) => a.kind === kind);
const connectedCount = (accounts: ConnectorAccount[]) => accounts.filter((a) => !a.needsSignIn).length;

const runtimes: { id: ConnectorRuntime; name: string }[] = [
  { id: "codex-app-server", name: "Codex" }, { id: "grok-acp", name: "Grok Build" },
];
const accessLabel = (access: ConnectorGrant["access"]) => access === "write"
  ? t("读写 · 写入需审批", "Read and write · approval required") : t("只读", "Read only");
const accessField = (canWrite: boolean, initial: ConnectorGrant["access"] = "read") =>
  options<ConnectorGrant["access"]>("access", t("权限", "Permission"), canWrite ? ["read", "write"] : ["read"], accessLabel, initial);

export function ConnectorsPage(p: ManagementProps) {
  const [query, setQuery] = createSignal("");
  const [connectedOnly, setConnectedOnly] = createSignal(false);
  const [signIn, setSignIn] = createSignal<{
    kind: ConnectorKind; configured: boolean; another: boolean; account?: ConnectorAccount;
  }>();
  const bots = () => p.w.agents().filter(({ id }) => !id.includes("~"));
  const changed = () => p.w.changed();
  const resource = "connectors";
  const selected = () => ConnectorKindSchema.safeParse(p.recordId).data;

  function connect(settings: ConnectorSettings, kind: ConnectorKind, account?: ConnectorAccount) {
    setSignIn({ kind, configured: settings.signInAvailable[kind], account,
      another: !account && accountsOf(settings, kind).length > 0 });
  }

  function useToken() {
    setSignIn(undefined);
    p.show({
      title: t("连接 GitHub", "Connect GitHub"),
      fields: [{ ...textField("token", t("细粒度访问令牌", "Fine-grained access token")), type: "password" }, accessField(true)],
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

  function configureOAuth(kind: ConnectorKind, resume = false) {
    const account = signIn()?.account;
    setSignIn(undefined);
    p.show({
      title: t("配置 " + names[kind] + " OAuth", "Configure " + names[kind] + " OAuth"),
      fields: [
        textField("clientId", t("客户端 ID", "Client ID")),
        ...(kind === "outlook" ? [
          { ...textField("tenant", t("租户", "Tenant"), "common"), optional: true },
        ] : [
          { ...textField("secret", t("客户端密钥", "Client secret")), type: "password" as const, optional: kind === "github" },
        ]),
      ],
      submit: async ({ clientId, secret, tenant }) => {
        const settings = await api<ConnectorSettings>(resource + "/oauth/" + kind, "PATCH", {
          clientId, secret: secret || undefined, tenant: tenant || undefined,
        });
        changed();
        if (resume) connect(settings, kind, account);
      },
    });
  }

  function editGrant(account: ConnectorAccount, bot: boolean, grant?: ConnectorGrant, selected: string[] = []) {
    const [selectedAccess, setAccess] = createSignal(grant?.access ?? "read");
    const lines = (value?: string) => value?.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean) ?? [];
    p.show({
      title: grant ? t("编辑 Bot 权限", "Edit Bot access") : t("授权 Bot", "Grant Bot access"),
      fields: [
        ...(!grant ? [{ key: "agentId", label: "Bot", type: "select" as const,
          choices: bots().map(({ id, name }) => ({ value: id, label: name })) }] : []),
        { ...accessField(account.canWrite, grant?.access), change: (value) => setAccess(value === "write" ? "write" : "read") },
        ...(account.kind === "github" ? [
          options<"off" | "manage">("githubMobile", t("已配对设备", "Paired devices"), ["off", "manage"],
            v => v === "off" ? t("不共享", "Do not share") : t("允许查看和撤销仓库权限", "Allow viewing and revoking repository access"),
            grant?.githubMobile ?? "off"),
          ...(bot || grant?.githubIdentity === "bot" ? [options<"user" | "bot">("githubIdentity", t("操作身份", "Identity"),
            ["user", "bot"], v => v === "bot" ? "GitHub App [bot]" : account.label, grant?.githubIdentity ?? "user")] : []),
          textField("repositories", t("仓库 owner/repo（每行一项）", "Repositories owner/repo (one per line)"),
            (grant?.repositories ?? selected).join("\n"), true),
          { ...textField("writeRepositories", t("允许写入的仓库（每行一项）", "Writable repositories (one per line)"),
            grant?.writeRepositories?.join("\n"), true), visible: () => selectedAccess() === "write" },
        ] : []),
      ],
      submit: async ({ agentId, access, repositories, writeRepositories, githubIdentity, githubMobile }) => {
        await api(resource + "/grants", "PATCH", { connectionId: account.id, agentId: grant?.agentId ?? agentId, access,
          githubMobile: githubMobile === "manage" ? githubMobile : undefined, githubIdentity: githubIdentity || undefined, repositories: lines(repositories), ...(account.kind === "github" && access === "write" && {
            writeRepositories: lines(writeRepositories),
          }) });
        changed();
      },
    });
  }

  function confirmRemove(title: string, path: string) {
    p.show({ title, confirm: t("确认", "Confirm"), fields: [],
      submit: async () => { await api(path, "DELETE"); changed(); } });
  }

  function catalog(settings: () => ConnectorSettings) {
    const total = () => connectedCount(settings().accounts);
    const matches = () => ConnectorKindSchema.options.filter((kind) => {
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
                <Show when={accounts().some((a) => a.needsSignIn)}>
                  <small>{t("需要重新登录", "Sign-in required")}</small>
                </Show>
              </span>
            </a>
            <Show when={accounts().length} fallback={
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
        <section class="connector-runtime" aria-label={t("运行时自带连接器", "Runtime connectors")}>
          <h2>{t("运行时自带连接器", "Runtime connectors")}</h2>
          <p>{t("对从 ENTRA 打开或恢复的会话生效。", "Applies to sessions opened or resumed in ENTRA.")}</p>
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
          }}</For>
        </section>
      </Show>
    </>;
  }

  return <div class="connector-page">
    <Read source={p.w.revision} load={() => api<ConnectorSettings>(resource)}
      missingEndpoint={t("请更新本机守护进程以管理连接器。", "Update the local daemon to manage connectors.")}>
      {(settings) => <Show when={selected()} fallback={catalog(settings)}>{(kind) => {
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
          <div class="connector-accounts-heading">
            <h2>{t("账号与权限", "Accounts and access")}</h2>
            <button type="button" class="primary compact" onClick={() => connect(settings(), kind())}>
              <Plus size={15} aria-hidden="true" />
              {accounts().length ? t("添加另一个账号", "Add another account") : t("连接账号", "Connect account")}
            </button>
          </div>
          <For each={accounts()} fallback={<p class="connector-empty">{t("尚未连接账号", "No connected accounts")}</p>}>{(account) => {
            const grants = () => settings().grants.filter(({ connectionId }) => connectionId === account.id);
            return <div class="connector-account">
              <div class="connector-account-line">
                <div class="library-copy">
                  <div class="connector-identity">
                    <strong>{account.nickname || account.label}</strong>
                    <IconButton label={t("编辑账号标签", "Edit account label")} icon={Pencil} onClick={() => rename(account)} />
                  </div>
                  <Show when={account.nickname}><small>{account.label}</small></Show>
                  <small>{account.needsSignIn ? t("需要重新登录", "Sign-in required")
                    : grants().length ? accessLabel(account.canWrite ? "write" : "read") : t("尚未授权 Bot", "No Bot access")}</small>
                </div>
                <Show when={!account.needsSignIn}>
                  <button type="button" disabled={!bots().length} onClick={() => editGrant(account, !!settings().github?.bot)}>
                    {t("授权 Bot", "Grant Bot access")}
                  </button>
                </Show>
                <Show when={account.needsSignIn || settings().signInAvailable[kind()]}>
                  <button type="button" onClick={() => connect(settings(), kind(), account)}>
                    {account.needsSignIn ? t("重新登录", "Sign in again") : t("重新授权", "Reauthorize")}
                  </button>
                </Show>
                <button type="button" onClick={() => confirmRemove(t("断开 " + account.label, "Disconnect " + account.label),
                  resource + "/accounts/" + account.id)}>{t("断开连接", "Disconnect")}</button>
              </div>
              <Show when={account.kind === "github" && !account.needsSignIn && settings().github && bots().length}>
                <RepositoryPicker id={account.id} grant={repos => editGrant(account, !!settings().github?.bot, undefined, repos)} />
              </Show>
              <For each={grants()}>{(grant) => <><div class="connector-account-line connector-grant">
                <div class="library-copy">
                  <strong>{agentName(p.w, grant.agentId)}</strong>
                  <small>{accessLabel(grant.access)}{grant.repositories.length ? " · " + grant.repositories.join(", ") : ""}</small>
                  <Show when={grant.githubMobile === "manage"}><small>{t("已共享给配对设备", "Shared with paired devices")}</small></Show>
                  <Show when={grant.githubIdentity === "bot"}><small>GitHub App [bot]</small></Show>
                  <Show when={grant.writeRepositories?.length}>
                    <small>{t("可写仓库 ", "Writable repositories ")}{grant.writeRepositories?.join(", ")}</small>
                  </Show>
                </div>
                <button type="button" onClick={() => editGrant(account, !!settings().github?.bot, grant)}>{t("编辑权限", "Edit access")}</button>
                <button type="button" onClick={() => confirmRemove(t("撤销 Bot 权限", "Revoke Bot access"),
                  resource + "/grants/" + grant.connectionId + "/" + encodeURIComponent(grant.agentId))}>{t("撤销", "Revoke")}</button>
              </div>
                <Show when={account.kind === "github" && settings().github}>{github =>
                  <GitHubAutomation github={github()} grant={grant} name={agentName(p.w, grant.agentId)} changed={changed}
                    remove={id => confirmRemove(t("移除 GitHub 自动化", "Remove GitHub automation"), resource + "/github/rules/" + id)} />}
                </Show>
              </>}</For>
            </div>;
          }}</For>
          <details class="connector-advanced">
            <summary><Settings size={16} />{t("连接设置", "Connection settings")}<ChevronRight size={15} /></summary>
            <p>{settings().signInAvailable[kind()]
              ? t("更换 OAuth 应用后，已连接的账号需要重新登录。", "Changing the OAuth app requires connected accounts to sign in again.")
              : t("此主机尚未配置 OAuth 应用。设置一次后即可通过浏览器登录。", "Set up OAuth once on this host to enable browser sign-in.")}</p>
            <div class="connector-actions">
              <button type="button" onClick={() => configureOAuth(kind())}>{t("配置 OAuth", "Configure OAuth")}</button>
              <Show when={kind() === "github"}>
                <Show when={settings().github?.installUrl}>{url =>
                  <a href={url()} target="_blank" rel="noopener noreferrer" onClick={e => {
                    if (native) { e.preventDefault(); void openUrl(url()).catch(p.w.report); }
                  }}>{t("管理 GitHub App 仓库", "Manage GitHub App repositories")}</a>}
                </Show>
                <button type="button" onClick={useToken}>{t("使用令牌", "Use token")}</button>
              </Show>
            </div>
          </details>
        </section>;
      }}</Show>}
    </Read>
    <Show when={signIn()} keyed>{(request) => (
      <ConnectorSignIn {...request} configure={() => configureOAuth(request.kind, true)}
        token={useToken} changed={changed} close={() => setSignIn(undefined)} />
    )}</Show>
  </div>;
}
