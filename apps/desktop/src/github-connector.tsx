import { GitHubEventSchema, type GitHubEvent, type GitHubRepository, type ConnectorGrant, type ConnectorSettings } from "@entra/contracts";
import { createSignal, For, Show } from "solid-js";
import { api } from "./api";
import { Check, ChevronRight, Search } from "./icons";
import { t } from "./preferences";
import { path } from "./workbench";
import { Modal } from "./ui";

const labels: Record<GitHubEvent, [string, string]> = {
  "issue.opened": ["新建 Issue", "Issue opened"], "issue.closed": ["关闭 Issue", "Issue closed"],
  "issue.labeled": ["添加标签", "Issue labeled"], "pr.opened": ["新建 PR", "PR opened"],
  "pr.updated": ["更新提交", "PR updated"], "pr.reviewRequested": ["请求评审", "Review requested"],
  "pr.reviewSubmitted": ["提交评审", "Review submitted"], "pr.checksFailed": ["检查失败", "Checks failed"],
  "pr.merged": ["合并 PR", "PR merged"], comment: ["新增评论", "New comment"],
  mention: ["提到我", "Mention"], assigned: ["指派给我", "Assigned to me"],
};
const label = (event: GitHubEvent) => t(...labels[event]);
const toggle = <T,>(items: T[], item: T) => items.includes(item) ? items.filter(v => v !== item) : [...items, item];

export function RepositoryPicker(p: { id: string; grant(repositories: string[]): void }) {
  const [items, setItems] = createSignal<GitHubRepository[]>([]);
  const [selected, setSelected] = createSignal<string[]>([]);
  const [query, setQuery] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal(false);
  const [more, setMore] = createSignal(false);
  const [page, setPage] = createSignal(0);
  const [remote, setRemote] = createSignal("");
  function search(value: string) {
    setRemote(value);
    setPage(0);
    setItems([]);
    setMore(false);
    void load();
  }
  async function load() {
    if (busy()) return;
    setBusy(true);
    setError(false);
    try {
      const next = page() + 1;
      const result = await api<{ repositories: GitHubRepository[]; more: boolean }>(
        "connectors/github/" + p.id + "/repositories?page=" + next + (remote() ? "&q=" + encodeURIComponent(remote()) : ""));
      setItems(previous => [...previous, ...result.repositories]);
      setPage(next);
      setMore(result.more);
    } catch { setError(true); }
    finally { setBusy(false); }
  }
  return <details class="gh-repos" onToggle={e => { if (e.currentTarget.open && !page()) void load(); }}>
    <summary><ChevronRight size={15} />{t("浏览仓库", "Browse repositories")}</summary>
    <div class="connector-search">
      <Search size={15} />
      <input type="search" aria-label={t("搜索已加载仓库", "Search loaded repositories")}
        placeholder={t("搜索已加载仓库", "Search loaded repositories")} value={query()} onInput={e => setQuery(e.currentTarget.value)} />
    </div>
    <div class="connector-actions">
      <Show when={query().trim() && query().trim() !== remote()}>
        <button type="button" disabled={busy()} onClick={() => search(query().trim())}>{t("搜索 GitHub 公开仓库", "Search public GitHub repositories")}</button>
      </Show>
      <Show when={remote()}>
        <button type="button" disabled={busy()} onClick={() => { setQuery(""); search(""); }}>{t("返回我的仓库", "My repositories")}</button>
      </Show>
    </div>
    <div class="gh-repo-list">
      <For each={items().filter(repo => remote() === query().trim() && !!remote() || repo.full_name.includes(query().trim().toLowerCase()))}
        fallback={!busy() && !error() && <p>{t("没有匹配的仓库", "No matching repositories")}</p>}>
        {repo => <button type="button" aria-pressed={selected().includes(repo.full_name)}
          onClick={() => setSelected(list => toggle(list, repo.full_name))}>
          <span>{repo.full_name}</span><small>{repo.private ? t("私有", "Private") : t("公开", "Public")}</small>
          <Check size={15} aria-hidden="true" />
        </button>}
      </For>
    </div>
    <div class="connector-actions">
      <Show when={busy() || error() || more()}>
        <button disabled={busy()} type="button" onClick={() => void load()}>
          {busy() ? t("加载中…", "Loading…") : error() ? t("读取失败，重试", "Retry loading") : t("加载更多", "Load more")}
        </button>
      </Show>
      <button type="button" disabled={!selected().length} onClick={() => p.grant(selected())}>
        {t("授权所选仓库", "Grant selected repositories")} ({selected().length})
      </button>
    </div>
  </details>;
}

export function GitHubAutomation(p: {
  github: NonNullable<ConnectorSettings["github"]>; grant: ConnectorGrant; name: string;
  changed(): void; remove(id: string): void;
}) {
  const [open, setOpen] = createSignal(false);
  const [repos, setRepos] = createSignal<string[]>([]);
  const [events, setEvents] = createSignal<GitHubEvent[]>([]);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const rules = () => p.github.rules.filter(rule => rule.agentId === p.grant.agentId && rule.connectionId === p.grant.connectionId);
  async function submit(e: SubmitEvent & { currentTarget: HTMLFormElement }) {
    e.preventDefault();
    if (busy()) return;
    const form = new FormData(e.currentTarget);
    setBusy(true);
    try {
      await api("connectors/github/rules", "POST", { connectionId: p.grant.connectionId, agentId: p.grant.agentId,
        events: events(), repositories: repos(), instruction: form.get("instruction"), branch: form.get("branch"),
        baseBranch: form.get("baseBranch"), labels: String(form.get("labels") ?? "").split(/[,，]/u).map(s => s.trim()).filter(Boolean),
        title: form.get("title"), ignoreBots: form.has("ignoreBots"), firstTime: form.has("firstTime") });
      setOpen(false);
      p.changed();
    } catch { setError(t("保存失败，请检查仓库授权和 Webhook 配置。", "Check the repository grant and webhook settings.")); }
    finally { setBusy(false); }
  }
  const history = () => p.github.deliveries?.filter(item => item.agentId === p.grant.agentId && item.connectionId === p.grant.connectionId);
  return <div class="gh-rules">
    <Show when={history()?.length}>
      <details class="gh-repos">
        <summary><ChevronRight size={15} />{t("最近触发的任务", "Recent tasks")}</summary>
        <For each={history()}>{item =>
          <a class="nav-row" href={path("tasks", item.taskId)}>{item.repository}#{item.number} · {label(item.event)}</a>}
        </For>
      </details>
    </Show>
    <For each={rules()}>{rule => <div class="connector-account-line">
      <div class="library-copy"><strong>{rule.events.map(label).join(" · ")}</strong>
        <small>{[...rule.repositories, rule.branch, rule.baseBranch && "→ " + rule.baseBranch, ...(rule.labels ?? []), rule.title, rule.firstTime && t("首次贡献", "First contribution"),
          rule.ignoreBots && t("忽略机器人", "Ignore bots")].filter(Boolean).join(" · ")}</small>
        <small>{rule.instruction}</small></div>
      <button type="button" onClick={() => p.remove(rule.id)}>{t("移除规则", "Remove rule")}</button>
    </div>}</For>
    <Show when={p.github.webhook} fallback={<small>{t("在主机配置 GitHub Webhook 后可自动创建任务。", "Configure the GitHub webhook on the host to start tasks.")}</small>}>
      <button type="button" onClick={() => {
        setRepos(p.grant.repositories.slice(0, 1)); setEvents([]); setError(""); setOpen(true);
      }}>{t("添加自动化", "Add automation")}</button>
    </Show>
    <Show when={open()}>
      <Modal title={t("GitHub 自动化", "GitHub automation")} close={() => setOpen(false)} class="gh-rule-dialog">
        <form onSubmit={submit}>
          <strong>{p.name}</strong>
          <fieldset><legend>{t("仓库", "Repositories")}</legend>
            <For each={p.grant.repositories}>{repo =>
              <button type="button" aria-pressed={repos().includes(repo)} onClick={() => setRepos(v => toggle(v, repo))}>{repo}</button>}
            </For>
          </fieldset>
          <fieldset><legend>{t("任一事件发生时创建任务", "Start a task on any of these events")}</legend>
            <For each={GitHubEventSchema.options}>{event =>
              <button type="button" aria-pressed={events().includes(event)} onClick={() => setEvents(v => toggle(v, event))}>{label(event)}</button>}
            </For>
          </fieldset>
          <label class="field">{t("任务要求", "Task instructions")}<textarea required name="instruction" maxlength={2000} rows={3} /></label>
          <div class="gh-filters">
            <label class="field">{t("标题包含（可选）", "Title contains (optional)")}<input name="title" maxlength={120} /></label>
            <label class="field">{t("来源分支（可选）", "Head branch (optional)")}<input name="branch" maxlength={200} /></label>
            <label class="field">{t("目标分支（可选）", "Base branch (optional)")}<input name="baseBranch" maxlength={200} /></label>
            <label class="field">{t("任一标签（逗号分隔）", "Any label (comma separated)")}<input name="labels" maxlength={1530} /></label>
            <label><input type="checkbox" name="ignoreBots" checked />{t("忽略机器人", "Ignore bots")}</label>
            <label><input type="checkbox" name="firstTime" />{t("仅首次贡献者", "First-time contributors")}</label>
          </div>
          <Show when={error()}><p role="alert">{error()}</p></Show>
          <button type="submit" class="primary" disabled={busy() || !repos().length || !events().length}>{t("保存规则", "Save rule")}</button>
        </form>
      </Modal>
    </Show>
  </div>;
}
