import { For, Index, Show, createResource, createSignal, onMount } from "solid-js";
import { Select } from "./select";
import {
  ArrowLeft,
  Check,
  ChevronRight,
  Cpu,
  Monitor,
  Moon,
  RefreshCw,
  Sun,
} from "./icons";
import type { ProviderCapabilities, ProviderProfile } from "@entra/contracts";
import { api } from "./api";
import { language, reduceMotion, replyBackground, setReplyBackground, setLanguage, setReduceMotion, setTheme, theme, t } from "./preferences";
import { Avatar, DownloadProgress, IconButton } from "./ui";
import { checkRunner, connectLabel, RunnerExecutableDialog } from "./runners";
import { runnerUpdateBusy } from "./runner-updates";
import { RuntimeIcon, runnerDiagnostic, runnerName, runnerSource, runnerStatus, supportsDeviceLogin } from "./runtime-display";
import {
  Collection,
  Facts,
  PageHeading,
  RecordDetail,
  path,
  type ManagementProps,
} from "./workbench";
const executionMode = (s: ProviderProfile["isolationMode"]) =>
  ({
    host: t("宿主机环境", "Host environment"),
    "l1-home": t("独立主目录", "Isolated home"),
    "l2-sandbox": t("系统沙箱", "OS sandbox"),
    "l3-docker": t("容器", "Container"),
  })[s];
const capabilities: Record<keyof ProviderCapabilities, readonly [string, string]> = {
  nativeSystemPrompt: ["系统提示", "System prompt"],
  projectInstructions: ["项目指令", "Project instructions"],
  supportsResume: ["恢复会话", "Resume session"],
  supportsSteer: ["运行中追加指令", "Steer a run"],
  supportsMcp: ["MCP 工具", "MCP tools"],
  supportsMediaInput: ["媒体输入", "Media input"],
  reportsCacheMetrics: ["缓存计量", "Cache metrics"],
};
function AntigravityApproval() {
  const endpoint = "providers/antigravity-acp/auto-approval";
  const [policy, { mutate }] = createResource(() => api<{ enabled: boolean }>(endpoint).catch(() => undefined));
  const [confirm, setConfirm] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  async function save(enabled: boolean) {
    setBusy(true);
    setError("");
    try {
      mutate(await api<{ enabled: boolean }>(endpoint, "PATCH", { enabled }));
      setConfirm(false);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  return <Show when={policy()}>{(current) => <>
    <h3>{t("工具自动审批", "Automatic tool approval")}</h3>
    <p class="muted runner-dialog-note">{t(
      "仅在可信环境开启。从下次新建或恢复会话起，此主机上所有使用 Antigravity 的助手都可能直接执行命令和修改文件。ENTRA 连接器仍按各自的授权执行。",
      "Enable only in a trusted environment. From the next new or resumed session, all Antigravity bots on this host may run commands and edit files directly. ENTRA connector permissions still apply.",
    )}</p>
    <div class="actions">
      <Show when={confirm()} fallback={
        <button disabled={busy()} onClick={() => current().enabled ? void save(false) : setConfirm(true)}>
          {current().enabled ? t("关闭自动审批", "Disable automatic approval") : t("开启自动审批", "Enable automatic approval")}
        </button>
      }>
        <button disabled={busy()} onClick={() => void save(true)}>{t("确认允许自动执行", "Confirm automatic execution")}</button>
        <button disabled={busy()} onClick={() => setConfirm(false)}>{t("取消", "Cancel")}</button>
      </Show>
    </div>
    <Show when={error()}><p role="alert" class="error">{error()}</p></Show>
  </>}</Show>;
}

export function ProvidersPage(p: ManagementProps & { connectRunner(runner: ProviderProfile): void; backToCreate?: () => void }) {
  const [checked, setChecked] = createSignal("");
  const [imported, setImported] = createSignal("");
  const [setup, setSetup] = createSignal<ProviderProfile>();
  onMount(() => void p.w.runnerUpdates.refresh());
  const [localAuth, { refetch }] = createResource(async () => {
    try {
      return (await api<{ providerIds: string[] }>("providers/local-auth")).providerIds;
    } catch {
      return [];
    }
  });
  const statusText = (runner: ProviderProfile) => runner.startupPending
    ? t("正在启动", "Starting") : runnerStatus(runner.status);
  const supportsCheck = (runner: ProviderProfile) => supportsDeviceLogin(runner) || runner.kind === "opencode-acp";
  async function check(runner: ProviderProfile) {
    await p.act(async () => {
      setChecked("");
      await checkRunner(runner);
      await p.w.refresh();
      void p.w.runnerUpdates.refresh();
      void refetch();
      setChecked(runner.id);
    });
  }
  async function importAuth(runner: ProviderProfile) {
    await p.act(async () => {
      setImported("");
      await api(`providers/${encodeURIComponent(runner.id)}/import`, "POST");
      await p.w.refresh();
      void refetch();
      setImported(runner.id);
    });
  }
  function RunnerAction(props: { runner: ProviderProfile; detail?: boolean }) {
    const found = () => props.runner.isolationMode !== "host" &&
      localAuth()?.includes(props.runner.id) && props.runner.status !== "unavailable";
    const needsExecutable = () => props.runner.status === "unavailable" &&
      (props.runner.diagnostic == null || ["executable_missing", "executable_unusable", "launcher_dependency_missing"]
        .includes(props.runner.diagnostic));
    const update = () => p.w.runnerUpdates.for(props.runner.id);
    return (
      <div class="provider-actions">
        <Show when={update()?.supported && (needsExecutable() || update()?.updateAvailable || update()?.phase === "failed" || runnerUpdateBusy(update())) && update()}>
          {(job) => <button class="compact primary" disabled={p.busy || runnerUpdateBusy(job())}
            aria-label={needsExecutable() ? t(`安装 ${runnerName(props.runner)}`, `Install ${runnerName(props.runner)}`)
              : t(`更新 ${runnerName(props.runner)}`, `Update ${runnerName(props.runner)}`)}
            onClick={() => void p.act(() => p.w.runnerUpdates.install(job().id))}>
            {needsExecutable() ? t("安装", "Install") : job().latestVersion && job().updateAvailable
              ? t(`更新至 ${job().latestVersion}`, `Update to ${job().latestVersion}`) : t("更新", "Update")}
          </button>}
        </Show>
        <Show when={supportsCheck(props.runner) && props.runner.status !== "disabled" &&
          (props.detail || needsExecutable() && !update()?.supported)}>
          <button class="compact" disabled={p.busy || runnerUpdateBusy(update())}
            onClick={() => setSetup(props.runner)}>
            {t("配置 CLI", "Configure CLI")}
          </button>
        </Show>
        <Show when={found()}>
          <button class="compact" classList={{ primary: props.runner.status === "auth_required" }}
            disabled={p.busy || runnerUpdateBusy(update())} onClick={() => void importAuth(props.runner)}>
            {props.runner.status === "auth_required"
              ? t("导入本机授权", "Import local authorization")
              : t("更新本机授权", "Update from local authorization")}
          </button>
        </Show>
        <Show when={supportsDeviceLogin(props.runner) && props.runner.status === "auth_required"}>
          <button class="compact" classList={{ primary: !found() }} disabled={p.busy || runnerUpdateBusy(update())}
            onClick={() => p.connectRunner(props.runner)}>{connectLabel(props.runner)}</button>
        </Show>
        <Show when={supportsCheck(props.runner) && props.runner.status !== "disabled" &&
          (props.runner.isolationMode === "host" || props.runner.status !== "auth_required" || !supportsDeviceLogin(props.runner))}>
          <button class="compact" disabled={p.busy || runnerUpdateBusy(update())} onClick={() => void check(props.runner)}>
            {t(`检查 ${runnerName(props.runner)}`, `Check ${runnerName(props.runner)}`)}
          </button>
        </Show>
      </div>
    );
  }
  function RunnerInstallStatus(props: { id: string }) {
    const progress = () => p.w.runnerUpdates.for(props.id);
    const size = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
    return <Show when={progress()?.phase !== "idle" && progress()}>{(job) => {
      const message = () => {
        switch (job().phase) {
          case "checking": return t("正在查询官方版本…", "Checking the official release…");
          case "applying": return t("正在安装并检查运行时…", "Installing and checking the runtime…");
          case "failed": return job().error;
          case "downloading": {
            const transferred = job().downloadedBytes;
            const total = job().totalBytes;
            const detail = transferred === undefined ? "" : ` ${size(transferred)}${total ? ` / ${size(total)}` : ""}`;
            return t(`正在下载${detail}…`, `Downloading${detail}…`);
          }
        }
      };
      const percent = () => {
        const { downloadedBytes, totalBytes } = job();
        return downloadedBytes !== undefined && totalBytes ? Math.min(100, Math.round(100 * downloadedBytes / totalBytes)) : undefined;
      };
      return <div class="provider-check-result">
        <p classList={{ error: job().phase === "failed", muted: job().phase !== "failed" }}
          role={job().phase === "failed" ? "alert" : "status"}>{message()}</p>
        <Show when={job().phase === "downloading"}><DownloadProgress percent={percent()} /></Show>
      </div>;
    }}</Show>;
  }
  return (
    <>
      <PageHeading title={t("运行时", "Runtime")}>
        <Show when={p.backToCreate}>
          <button class="compact" onClick={() => p.backToCreate?.()}>
            <ArrowLeft size={15} />{t("返回新建助手", "Back to new agent")}
          </button>
        </Show>
        <IconButton
          icon={RefreshCw}
          label={t("刷新运行时", "Refresh runtimes")}
          onClick={() =>
            p.act(async () => {
              await Promise.all([p.w.refresh(), p.w.runnerUpdates.refresh()]);
              void refetch();
            })
          }
        />
      </PageHeading>
      <Collection
        rows={p.w.providers()}
        groups={[
          { id: "ready", label: runnerStatus("ready"), include: (r) => r.status === "ready" },
          { id: "other", label: t("待配置", "Needs setup"), include: (r) => r.status !== "ready" },
        ]}
        text={(r) => [r.name, r.kind, r.id, executionMode(r.isolationMode)].join(" ")}
        icon={Cpu}
        empty={t("还没有运行时", "No runtimes yet")}
        searchLabel={t("搜索运行时", "Search runtimes")}
      >
        {(rows) => (
          <div class="library-list">
            <For each={rows()}>
              {(r) => (
                <div class="library-row provider-row">
                  <a class="provider-record" href={path("providers", r.id)}>
                    <span class="record-icon"><RuntimeIcon kind={r.kind} size={20} /></span>
                    <span class="library-copy">
                      <strong>{runnerName(r)}</strong>
                      <span classList={{ "runner-ready": r.status === "ready", "runner-auth": r.status === "auth_required" }}>
                        {statusText(r)} <span class="runner-isolation">· {executionMode(r.isolationMode)}</span>
                      </span>
                    </span>
                    <ChevronRight class="row-chevron" size={15} />
                  </a>
                  <RunnerAction runner={r} />
                  <RunnerInstallStatus id={r.id} />
                  <Show when={imported() === r.id}>
                    <p class="muted provider-check-result" role="status">{t("已导入本机授权。", "Local authorization imported.")}</p>
                  </Show>
                  <Show when={supportsCheck(r) && !r.startupPending && r.status === "unavailable" && (r.diagnostic || checked() === r.id)}>
                    <p class="error provider-check-result" role={checked() === r.id ? "status" : undefined}>{runnerDiagnostic(r)}</p>
                  </Show>
                </div>
              )}
            </For>
          </div>
        )}
      </Collection>
      <RecordDetail<ProviderProfile> id={p.recordId} page="providers" rows={p.w.providers()} title={runnerName}>
        {(r) => (
          <>
            <Facts
              entries={[
                [t("状态", "Status"), statusText(r())],
                [t("版本", "Version"), r().version || t("未报告", "Not reported")],
                [t("CLI 来源", "CLI source"), runnerSource(r().executableSource)],
                [t("执行方式", "Execution"), executionMode(r().isolationMode)],
                [t("协议", "Protocol"), r().kind],
              ]}
            />
            <div class="actions"><RunnerAction runner={r()} detail /></div>
            <RunnerInstallStatus id={r().id} />
            <Show when={r().id === "antigravity-acp"}><AntigravityApproval /></Show>
            <Show when={supportsCheck(r()) && !r().startupPending && r().status === "unavailable"}>
              <p class="error runner-dialog-note" role={checked() === r().id ? "status" : undefined}>{runnerDiagnostic(r())}</p>
            </Show>
            <Show when={r().kind === "opencode-acp"}>
              <p class="muted runner-dialog-note">{t(
                "OpenCode 安装后可直接选择该运行时提供的免费模型。已经连接其他模型提供商时，可导入本机授权。",
                "Once installed, you can choose free models from OpenCode. Import local authorization to use providers you have connected.",
              )}</p>
            </Show>
            <Show when={r().command}>
              <h3>{t("启动命令", "Launch command")}</h3>
              <pre class="runner-command">{[r().command, ...r().args].join(" ")}</pre>
            </Show>
            <h3>{t("支持的能力", "Capabilities")}</h3>
            <ul class="capability-list">
              <For
                each={(Object.keys(capabilities) as (keyof ProviderCapabilities)[]).filter(
                  (k) => r().capabilities[k],
                )}
                fallback={<li class="muted">{t("未报告可用能力", "No capabilities reported")}</li>}
              >
                {(k) => (
                  <li>
                    <Check size={13} />
                    {t(...capabilities[k])}
                  </li>
                )}
              </For>
            </ul>
            <h3>{t("使用此运行时的助手", "Agents using this runtime")}</h3>
            <ul class="runtime-agents">
              <Index
                each={p.w.agents().filter((a) => a.providerId === r().id)}
                fallback={<li class="muted">{t("暂无关联助手", "No linked agents")}</li>}
              >
                {(a) => (
                  <li>
                    <a href={path("agents", a().id)} data-hint={a().name}>
                      <Avatar agent={a()} size="tiny" />
                      <span>{a().name}</span>
                    </a>
                  </li>
                )}
              </Index>
            </ul>
          </>
        )}
      </RecordDetail>
      <Show when={setup()} keyed>
        {(runner) => <RunnerExecutableDialog runner={runner} close={() => setSetup(undefined)} configured={async () => {
          await p.w.refresh();
          void p.w.runnerUpdates.refresh();
          void refetch();
          setChecked(runner.id);
        }} />}
      </Show>
    </>
  );
}

export function Settings() {
  const choices = () => [
    { id: "dark", label: t("深色", "Dark"), icon: Moon },
    { id: "light", label: t("浅色", "Light"), icon: Sun },
    { id: "system", label: t("跟随系统", "System"), icon: Monitor },
  ];
  return (
    <>
      <PageHeading title={t("外观", "Appearance")} />
      <fieldset class="theme-field">
        <legend>{t("主题", "Theme")}</legend>
        <div class="theme-options">
          <For each={choices()}>
            {(c) => (
              <label class={"theme-option " + c.id}>
                <input
                  type="radio"
                  name="theme"
                  value={c.id}
                  checked={theme() === c.id}
                  onChange={() => setTheme(c.id)}
                />
                <span class="theme-sample" aria-hidden="true">
                  <i />
                  <b>
                    <i />
                    <i />
                    <i />
                  </b>
                </span>
                <span class="theme-name">
                  <c.icon size={14} />
                  {c.label}
                  <Show when={theme() === c.id}>
                    <Check size={15} />
                  </Show>
                </span>
              </label>
            )}
          </For>
        </div>
      </fieldset>
      <h3>{t("显示与语言", "Display and language")}</h3>
      <div class="settings-group">
        <label class="setting">
          <span><strong>{t("Bot 回复底色", "Bot reply background")}</strong></span>
          <input type="checkbox" role="switch" checked={replyBackground()}
            onChange={(event) => setReplyBackground(event.currentTarget.checked)} />
        </label>
        <label class="setting">
          <span>
            <strong>{t("减少动态效果", "Reduce motion")}</strong>
            <small>{t("减少窗口内的过渡与动画", "Limit transitions and animations")}</small>
          </span>
          <input
            type="checkbox"
            role="switch"
            checked={reduceMotion()}
            onChange={(e) => setReduceMotion(e.currentTarget.checked)}
          />
        </label>
        <div class="setting">
          <span>
            <strong>{t("界面语言", "Language")}</strong>
            <small>{t("用于菜单、按钮和消息提示", "Used for menus, buttons and notices")}</small>
          </span>
          <Select label={t("界面语言", "Language")} value={language()} change={setLanguage}
            options={[{ value: "zh-CN", label: "简体中文" }, { value: "en", label: "English" }]} />
        </div>
      </div>
    </>
  );
}
