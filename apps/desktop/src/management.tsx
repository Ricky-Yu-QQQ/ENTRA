import { For, Show, createResource, createSignal } from "solid-js";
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
import { language, reduceMotion, setLanguage, setReduceMotion, setTheme, theme, t } from "./preferences";
import { IconButton } from "./ui";
import { checkRunner, connectLabel } from "./runners";
import { RuntimeIcon, runnerName, runnerStatus, supportsDeviceLogin } from "./runtime-display";
import {
  Collection,
  Facts,
  PageHeading,
  RecordDetail,
  path,
  type ManagementProps,
} from "./workbench";
const isolation = (s: ProviderProfile["isolationMode"]) =>
  ({
    "l1-home": t("独立主目录", "Isolated home"),
    "l2-sandbox": t("沙箱", "Sandbox"),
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
export function ProvidersPage(p: ManagementProps & { connectRunner(runner: ProviderProfile): void; backToCreate?: () => void }) {
  const [checked, setChecked] = createSignal("");
  const [imported, setImported] = createSignal("");
  const [localAuth, { refetch }] = createResource(async () => {
    try {
      return (await api<{ providerIds: string[] }>("providers/local-auth")).providerIds;
    } catch {
      return [];
    }
  });
  const supportsCheck = (runner: ProviderProfile) => supportsDeviceLogin(runner) || runner.kind === "opencode-acp";
  async function check(runner: ProviderProfile) {
    await p.act(async () => {
      setChecked("");
      const { status } = await checkRunner(runner);
      await p.w.refresh();
      void refetch();
      if (status === "unavailable") setChecked(runner.id);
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
  function RunnerAction(props: { runner: ProviderProfile }) {
    const found = () => localAuth()?.includes(props.runner.id) && props.runner.status !== "unavailable";
    return (
      <div class="provider-actions">
        <Show when={found()}>
          <button class="compact" classList={{ primary: props.runner.status === "auth_required" }}
            disabled={p.busy} onClick={() => void importAuth(props.runner)}>
            {props.runner.status === "auth_required"
              ? t("导入本机授权", "Import local authorization")
              : t("更新本机授权", "Update from local authorization")}
          </button>
        </Show>
        <Show when={supportsDeviceLogin(props.runner) && props.runner.status === "auth_required"}>
          <button class="compact" classList={{ primary: !found() }} disabled={p.busy}
            onClick={() => p.connectRunner(props.runner)}>{connectLabel(props.runner)}</button>
        </Show>
        <Show when={supportsCheck(props.runner) && props.runner.status !== "disabled" &&
          (props.runner.status !== "auth_required" || !supportsDeviceLogin(props.runner))}>
          <button class="compact" disabled={p.busy} onClick={() => void check(props.runner)}>
            {t(`检查 ${runnerName(props.runner)}`, `Check ${runnerName(props.runner)}`)}
          </button>
        </Show>
      </div>
    );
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
              await p.w.refresh();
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
        text={(r) => [r.name, r.kind, r.id, isolation(r.isolationMode)].join(" ")}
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
                        {runnerStatus(r.status)} <span class="runner-isolation">· {isolation(r.isolationMode)}</span>
                      </span>
                    </span>
                    <ChevronRight class="row-chevron" size={15} />
                  </a>
                  <RunnerAction runner={r} />
                  <Show when={imported() === r.id}>
                    <p class="muted provider-check-result" role="status">{t("已导入本机授权。", "Local authorization imported.")}</p>
                  </Show>
                  <Show when={checked() === r.id}>
                    <p class="error provider-check-result" role="status">{t(
                      "启动失败。请安装或更新 CLI，并确认 ENTRA 守护进程能通过 PATH 找到它。",
                      "Could not start the CLI. Install or update it and make sure it is on the ENTRA daemon's PATH.",
                    )}</p>
                  </Show>
                </div>
              )}
            </For>
          </div>
        )}
      </Collection>
      <RecordDetail id={p.recordId} page="providers" rows={p.w.providers()} title={runnerName}>
        {(r) => (
          <>
            <Facts
              entries={[
                [t("状态", "Status"), runnerStatus(r().status)],
                [t("版本", "Version"), r().version || t("未报告", "Not reported")],
                [t("隔离方式", "Isolation"), isolation(r().isolationMode)],
                [t("协议", "Protocol"), r().kind],
              ]}
            />
            <div class="actions"><RunnerAction runner={r()} /></div>
            <Show when={supportsCheck(r()) && r().status === "unavailable"}>
              <p class="muted runner-dialog-note" role={checked() === r().id ? "status" : undefined}>{t(
                "请安装或更新 CLI，并确认 ENTRA 守护进程能通过 PATH 找到它，再检查运行时。",
                "Install or update the CLI, put it on the ENTRA daemon's PATH, then check the runtime.",
              )}</p>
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
            <ul class="linked-records">
              <For
                each={p.w.agents().filter((a) => a.providerId === r().id)}
                fallback={<li class="muted">{t("暂无关联助手", "No linked agents")}</li>}
              >
                {(a) => (
                  <li>
                    <a href={path("agents", a.id)}>
                      <span>{a.name}</span>
                      <ChevronRight size={14} />
                    </a>
                  </li>
                )}
              </For>
            </ul>
          </>
        )}
      </RecordDetail>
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
