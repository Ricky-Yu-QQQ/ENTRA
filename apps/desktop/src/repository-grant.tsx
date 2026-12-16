import { GitHubOperationSchema, repositoryAccess, writableRepository, type ConnectorAccount, type ConnectorGrant,
  type GitHubAccess, type GitHubOperation, type GitHubRepository } from "@entra/contracts";
import { createMemo, createSignal, For, onMount, Show } from "solid-js";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, native } from "./api";
import { t } from "./preferences";
import { Select } from "./select";
import { Modal } from "./ui";
import { PermissionTable, policies } from "./permission-table";

export function RepositoryGrant(p: {
  account: ConnectorAccount; grant?: ConnectorGrant; bot: boolean; choices: { value: string; label: string }[];
  close(): void; changed(): void;
}) {
  const [agent, setAgent] = createSignal(p.grant?.agentId ?? p.choices[0]?.value);
  const [mobile, setMobile] = createSignal(p.grant?.githubMobile ?? "off");
  const [identity, setIdentity] = createSignal(p.grant?.githubIdentity ?? "user");
  const [rules, setRules] = createSignal((p.grant?.repositories ?? []).map(repo => repositoryAccess(repo, p.grant)));
  const [items, setItems] = createSignal<GitHubRepository[]>([]);
  const [known, setKnown] = createSignal(new Map<string, GitHubRepository>());
  const [query, setQuery] = createSignal("");
  const [owner, setOwner] = createSignal("");
  const [only, setOnly] = createSignal(false);
  const [remote, setRemote] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal(false);
  const [more, setMore] = createSignal(false);
  const [collapsed, setCollapsed] = createSignal<string[]>([]);
  const [saving, setSaving] = createSignal(false);
  const [failure, setFailure] = createSignal("");
  let page = 0;
  const names = createMemo(() => [...new Set([...items().map(r => r.full_name), ...rules().map(r => r.repository)])]);
  const selected = (name: string) => rules().find(r => r.repository === name);
  const visible = createMemo(() => names().filter(name => (!only() || selected(name)) &&
    (!owner() || name.startsWith(owner() + "/")) &&
    (remote() && remote() === query().trim() ? items().some(r => r.full_name === name) : name.includes(query().trim().toLowerCase()))));
  const labels = () => ({ issues: t("Issue 与评论", "Issues and comments"), pulls: t("创建、修改与评审 PR", "Create, edit and review PRs"),
    code: t("提交与推送代码", "Commit and push code"), merge: t("合并 PR", "Merge PRs"),
    deleteBranch: t("删除远端分支", "Delete remote branches") });
  function restriction(name: string, op: GitHubOperation) {
    const repo = known().get(name);
    if (!repo) return t("待加载", "Not loaded");
    if (repo.archived || repo.disabled) return t("仓库只读", "Repository read only");
    if (repo.appAccess && repo.appAccess.status !== "granted") return t("App 不可写", "App cannot write");
    if (op === "issues" && repo.has_issues === false) return t("Issues 未开启", "Issues disabled");
    if (repo.appAccess && !repo.appAccess.writes.includes(op)) return t("App 缺少写权限", "App permission missing");
    if ((op === "code" || op === "merge" || op === "deleteBranch" || identity() === "bot") && repo.permissions?.push === false)
      return t("账号无写权限", "No push access");
    return "";
  }
  function settingsLink(url: string, label: string) {
    return <a href={url} target="_blank" rel="noopener noreferrer" onClick={event => {
      if (native) {
        event.preventDefault();
        void openUrl(url).catch(error => setFailure(String(error)));
      }
    }}>{label} ↗</a>;
  }
  function update(name: string, patch: Partial<GitHubAccess>) {
    setRules(list => list.map(rule => rule.repository === name ? { ...rule, ...patch } : rule));
  }
  async function load(search?: string) {
    if (busy()) return;
    if (search !== undefined) {
      setRemote(search); setQuery(search); setOwner(""); setOnly(false); setItems([]); page = 0;
    }
    setBusy(true);
    setError(false);
    try {
      const result = await api<{ repositories: GitHubRepository[]; more: boolean }>(
        "connectors/github/" + p.account.id + "/repositories?page=" + (page + 1) + (remote() ? "&q=" + encodeURIComponent(remote()) : ""));
      setKnown(previous => {
        const next = new Map(previous);
        for (const repo of result.repositories) next.set(repo.full_name, repo);
        return next;
      });
      setItems(previous => [...previous, ...result.repositories]);
      page++;
      setMore(result.more);
    } catch { setError(true); }
    finally { setBusy(false); }
  }
  onMount(() => void load());
  async function save() {
    if (!agent() || !rules().length || saving()) return;
    setSaving(true);
    try {
      const writable = rules().filter(writableRepository).map(r => r.repository);
      await api("connectors/grants", "PATCH", {
        connectionId: p.account.id, agentId: agent(), repositories: rules().map(r => r.repository),
        githubAccess: rules(), access: writable.length ? "write" : "read", writeRepositories: writable.length ? writable : undefined,
        githubMobile: mobile(), githubIdentity: identity(),
      } satisfies ConnectorGrant);
      p.changed(); p.close();
    } catch (reason) { setFailure(String(reason)); setSaving(false); }
  }
  return <Modal class="repo-dialog" title={p.grant ? t("编辑 Bot 权限", "Edit Bot access") : t("授权 Bot", "Grant Bot access")} close={p.close}>
    <div class="repo-toolbar"><strong>{p.account.label}</strong>
      <button disabled={busy()} onClick={() => void load(remote())}>{t("刷新权限", "Refresh access")}</button>
      <Select label="Bot" options={p.choices} disabled={!!p.grant} value={agent()} change={setAgent} />
    </div>
    <div class="repo-toolbar">
      <input type="search" aria-label={t("搜索已加载仓库", "Search loaded repositories")} placeholder={t("搜索仓库", "Search repositories")}
        value={query()} onInput={e => setQuery(e.currentTarget.value)} />
      <Select label={t("所有者", "Owner")} value={owner()} change={setOwner} options={[{value:"",label:t("全部所有者","All owners")},
        ...[...new Set(names().map(n => n.split("/")[0]))].map(value => ({value,label:value}))]} />
      <label><input type="checkbox" checked={only()} onChange={e => setOnly(e.currentTarget.checked)} />{t("只看已选","Selected only")}</label>
    </div>
    <Show when={query().trim() && query().trim() !== remote()}>
      <button disabled={busy()} onClick={() => void load(query().trim())}>{t("搜索 GitHub 公开仓库", "Search public GitHub repositories")}</button>
    </Show>
    <Show when={remote()}><button disabled={busy()} onClick={() => void load("")}>{t("返回我的仓库","My repositories")}</button></Show>
    <small class="muted">{p.account.canWrite ? t("默认只读。协作仅开启 Issue、评论和 PR，推送、合并和删除远端分支需单独授权。", "Selected repositories start read-only. Enable push, merge and branch deletion separately.")
      : t("此账号只读。请在账号页重新授权读写后再启用写入。","Reconnect this account with write access to enable writes.")}</small>
    <div class="repo-results">
      <For each={visible()} fallback={!busy() && !error() && <p>{t("没有匹配的仓库","No matching repositories")}</p>}>{name => {
        const repo = () => known().get(name);
        const app = () => repo()?.appAccess;
        const installationUrl = () => {
          const id = app()?.installationId;
          const owner = name.split("/")[0]!;
          if (!id) return "https://github.com/settings/installations";
          const org = owner === p.account.label.toLowerCase() ? "" : "/organizations/" + encodeURIComponent(owner);
          return "https://github.com" + org + "/settings/installations/" + id;
        };
        const limited = () => app() && (app()?.status !== "granted" || app()?.writes.length !== GitHubOperationSchema.options.length);
        return <section>
          <div class="repo-toolbar repo-heading">
          <label><input type="checkbox" checked={!!selected(name)} disabled={!selected(name) && rules().length >= 100}
            onChange={e => setRules(e.currentTarget.checked ? [...rules(),repositoryAccess(name)] : rules().filter(r => r.repository !== name))} />
            <strong>{name}</strong><small class="muted">{repo() && (repo()?.private ? t("私有","Private") : t("公开","Public"))}</small>
          </label>
          <Show when={selected(name) && p.account.canWrite}>
            <button aria-expanded={!collapsed().includes(name)} onClick={() => setCollapsed(values =>
              values.includes(name) ? values.filter(n => n !== name) : [...values, name])}>
              {collapsed().includes(name) ? t("权限", "Permissions") : t("收起", "Collapse")}
            </button>
          </Show>
          </div>
          <div class="repo-notes">
            <Show when={limited()}>
              <span>{app()?.status === "unknown" ? t("未能核实 App 权限", "Could not verify App access")
                : app()?.status === "suspended" ? t("App 已暂停", "App suspended")
                : app()?.status === "missing" ? t("App 未授权", "App not authorized")
                : t("App 仅有部分写权限", "Limited App access")}</span>
              {settingsLink(installationUrl(), t("管理 App 授权", "Manage App access"))}
            </Show>
            <Show when={repo()?.has_issues === false}>
              <span>{t("Issues 未开启", "Issues disabled")}</span>
              <Show when={repo()?.permissions?.admin !== false}>
                {settingsLink("https://github.com/" + name + "/settings", t("仓库设置", "Repository settings"))}
              </Show>
            </Show>
            <Show when={repo()?.archived || repo()?.disabled}><span>{t("仓库只读", "Read only")}</span></Show>
          </div>
          <Show when={selected(name) && p.account.canWrite && !collapsed().includes(name)}>
            <div class="repo-toolbar">
              <For each={policies}>{mode => <button
                disabled={mode !== "deny" && !!(restriction(name,"issues") || restriction(name,"pulls"))}
                onClick={() => update(name,{issues:mode,pulls:mode,code:"deny",merge:"deny",deleteBranch:"deny"})}>
                {mode === "deny" ? t("只读","Read only") : mode === "ask" ? t("协作需审批","Ask for collaboration") : t("协作免审批","Auto collaboration")}
              </button>}</For>
            </div>
            <PermissionTable name={name} operations={GitHubOperationSchema.options} label={op => labels()[op]}
              value={op => selected(name)?.[op] ?? "deny"} restriction={op => restriction(name, op)}
              change={(op, policy) => update(name, { [op]: policy })} />
          </Show>
        </section>;
      }}</For>
      <Show when={busy() || more() || error()}><button disabled={busy()} onClick={() => void load()}>
        {busy() ? t("加载中…","Loading…") : error() ? t("读取失败，重试","Retry loading") : t("加载更多","Load more")}</button></Show>
    </div>
    <div class="repo-toolbar">
      <Select label={t("已配对设备","Paired devices")} options={[{value:"off",label:t("不共享","Do not share")},
        {value:"manage",label:t("允许查看和撤销仓库权限","Allow viewing and revoking repository access")}]}
        value={mobile()} change={v => setMobile(v === "manage" ? v : "off")} />
      <Show when={p.bot || p.grant?.githubIdentity === "bot"}><Select label={t("操作身份","Identity")} value={identity()}
        options={[{value:"user", label:p.account.label},{value:"bot",label:"GitHub App [bot]"}]} change={v => setIdentity(v === "bot" ? v : "user")} /></Show>
    </div>
    <Show when={failure()}><p class="error" role="alert">{failure()}</p></Show>
    <div class="repo-toolbar"><span>{t("已选仓库","Selected repositories")} {rules().length} / 100</span>
      <button class="primary" disabled={saving() || !rules().length || !agent()} onClick={() => void save()}>{t("保存","Save")}</button>
    </div>
  </Modal>;
}
