import { Match, Show, Switch, createSignal, onCleanup, onMount } from "solid-js";
import { Check, Copy, ExternalLink } from "./icons";
import { openUrl } from "@tauri-apps/plugin-opener";
import { RunnerLoginSchema, type Agent, type ProviderProfile, type RunnerLogin } from "@entra/contracts";
import { ApiError, api, native, pickRunnerExecutable } from "./api";
import { t } from "./preferences";
import { IconButton, Modal } from "./ui";

import { RuntimeModelPicker, type RuntimeSelection } from "./runtime-model-picker";
import type { RuntimeCatalog } from "./runtime-catalog";
import { runnerName } from "./runtime-display";

export const connectLabel = (runner: ProviderProfile) => t(`连接 ${runnerName(runner)}`, `Connect ${runnerName(runner)}`);

export async function checkRunner(runner: ProviderProfile) {
  try {
    const result = await api<{ provider: ProviderProfile }>(`providers/${encodeURIComponent(runner.id)}/check`, "POST");
    return result.provider;
  } catch (error) {
    throw connectionError(error);
  }
}

export function RunnerExecutableDialog(p: {
  runner: ProviderProfile;
  close(): void;
  configured(): Promise<unknown>;
}) {
  const [path, setPath] = createSignal(p.runner.command.startsWith("/") ? p.runner.command : "");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const openCode = p.runner.kind === "opencode-acp";
  const installUrl = openCode ? "https://opencode.ai/v1/docs/" : p.runner.kind === "codex-app-server"
    ? "https://developers.openai.com/codex/cli" : "https://x.ai/news/grok-build-cli";
  const title = t(`配置 ${runnerName(p.runner)} CLI`, `Configure ${runnerName(p.runner)} CLI`);

  async function save(selection: { command: string | null } | { install: true }) {
    if (busy()) return;
    setBusy(true);
    setError("");
    try {
      await api(`providers/${encodeURIComponent(p.runner.id)}/executable`, "PATCH", selection);
      await p.configured();
      p.close();
    } catch (err) {
      if (err instanceof ApiError && err.status === 422) {
        setError("install" in selection
          ? t("此平台暂不支持自动安装。", "Automatic installation is unavailable on this platform.")
          : t("请选择守护进程主机上的有效可执行文件。", "Choose a valid executable on the daemon host."));
      } else if (err instanceof ApiError && err.status === 502 && "install" in selection) {
        setError(t("OpenCode 下载或校验失败。可选择已安装的可执行文件。", "OpenCode could not be downloaded and verified. Choose an installed executable."));
      } else {
        setError(connectionError(err).message);
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal class="runner-executable-dialog" title={title} close={() => !busy() && p.close()}>
      <form onSubmit={(event) => {
        event.preventDefault();
        if (path().trim()) void save({ command: path() });
      }}>
        <label class="field">
          {t("守护进程主机上的可执行文件路径", "Executable path on the daemon host")}
          <input value={path()} onInput={(event) => {
            setPath(event.currentTarget.value);
            setError("");
          }} spellcheck={false}
            disabled={busy()} />
        </label>
        <div class="actions">
          <Show when={native}>
            <button type="button" class="compact" disabled={busy()} onClick={() => {
              void pickRunnerExecutable(t("选择 CLI 可执行文件", "Select a CLI executable")).then((picked) => {
                if (picked) setPath(picked);
              }).catch((err) => setError(connectionError(err).message));
            }}>{t("浏览文件", "Browse files")}</button>
          </Show>
          <Show when={p.runner.command.startsWith("/")}>
            <button type="button" class="compact" disabled={busy()} onClick={() => void save({ command: null })}>
              {t("恢复自动查找", "Restore automatic lookup")}
            </button>
          </Show>
          <a href={installUrl} target="_blank" rel="noreferrer" onClick={(event) => {
            if (!native) return;
            event.preventDefault();
            void openUrl(installUrl).catch((err) => setError(connectionError(err).message));
          }}>{t("官方安装说明", "Official installation instructions")}</a>
        </div>
        <Show when={error()}><p class="error" role="alert">{error()}</p></Show>
        <Show when={busy()}><p class="runner-dialog-note" role="status">{t("正在配置并检查运行时…", "Configuring and checking the runtime…")}</p></Show>
        <footer class="form-footer">
          <Show when={openCode && p.runner.status === "unavailable"}>
            <button type="button" disabled={busy()} onClick={() => void save({ install: true })}>
              {t("下载并安装 OpenCode", "Download and install OpenCode")}
            </button>
          </Show>
          <button type="submit" class="primary" disabled={busy() || !path().trim()}>{t("保存并检查", "Save and check")}</button>
        </footer>
      </form>
    </Modal>
  );
}

function connectionError(error: unknown) {
  if (error instanceof ApiError && error.status === 404)
    return new Error(t("请升级工作区的 ENTRA 守护进程后再连接运行时。", "Update the ENTRA daemon for this workspace to connect a runtime."));
  return error instanceof Error ? error : new Error(String(error));
}

export function RunnerPicker(p: {
  agent: Agent;
  runners: readonly ProviderProfile[];
  catalog: RuntimeCatalog;
  close(): void;
  use(choice: RuntimeSelection): Promise<void>;
  details(id?: string): void;
}) {
  const [choice, setChoice] = createSignal<RuntimeSelection>({
    providerId: p.agent.providerId,
    modelName: p.agent.modelName ?? "",
    reasoningEffort: p.agent.reasoningEffort ?? "",
  });
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const changed = () => Boolean(choice().modelName) && (
    choice().providerId !== p.agent.providerId || choice().modelName !== p.agent.modelName ||
    choice().reasoningEffort !== (p.agent.reasoningEffort ?? "")
  );
  async function use() {
    if (!changed() || busy()) return;
    setBusy(true);
    setError("");
    try {
      await p.use(choice());
      p.close();
    } catch (err) {
      setError(connectionError(err).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal class="runner-picker-dialog" title={t("切换运行时", "Switch runtime")} close={() => !busy() && p.close()}>
      <RuntimeModelPicker runtimes={p.runners} catalog={p.catalog} value={choice()} change={setChoice} manage={p.details}
        expanded disabled={busy()} />
      <Show when={error()}><p class="error" role="alert">{error()}</p></Show>
      <footer>
        <button type="button" onClick={p.close} disabled={busy()}>{t("取消", "Cancel")}</button>
        <button class="primary" type="button" disabled={!changed() || busy()} onClick={() => void use()}>
          {t("应用", "Apply")}
        </button>
      </footer>
    </Modal>
  );
}

export function RunnerLoginDialog(p: {
  runner: ProviderProfile;
  close(): void;
  refresh(): Promise<unknown>;
  use?: () => Promise<void>;
}) {
  const [state, setState] = createSignal<RunnerLogin>({ status: "starting" });
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [copied, setCopied] = createSignal(false);
  const resource = `providers/${encodeURIComponent(p.runner.id)}/login`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  const pending = () => {
    const login = state();
    return login.status === "pending" ? login : undefined;
  };

  async function request(method: "GET" | "POST" | "DELETE") {
    clearTimeout(timer);
    const current = ++generation;
    if (method !== "GET") {
      setBusy(true);
      setError("");
      setCopied(false);
    }
    try {
      const next = RunnerLoginSchema.parse(await api(resource, method));
      if (current !== generation) return;
      if (method === "DELETE") {
        if (next.status === "ready") await p.refresh();
        p.close();
        return;
      }
      setState(next);
      if (next.status === "ready") await p.refresh();
      if (next.status === "pending" || next.status === "starting") {
        timer = setTimeout(() => void request("GET"), 1500);
      }
    } catch (error) {
      if (current !== generation) return;
      setError(connectionError(error).message);
      if (state().status !== "ready" && method !== "DELETE") setState({ status: "failed" });
    } finally {
      if (current === generation && method !== "GET") setBusy(false);
    }
  }
  function close() {
    if (busy()) return;
    if (pending() || state().status === "starting") void request("DELETE");
    else p.close();
  }
  async function use() {
    if (!p.use) return p.close();
    setBusy(true);
    setError("");
    try {
      await p.use();
      p.close();
    } catch (error) {
      setError(connectionError(error).message);
    } finally {
      setBusy(false);
    }
  }
  onMount(() => void request("POST"));
  onCleanup(() => {
    generation++;
    clearTimeout(timer);
  });

  return (
    <Modal title={connectLabel(p.runner)} close={close}>
      <Show when={pending()}>
        {(login) => (
          <>
            <p class="runner-dialog-note">{t(
              "在浏览器登录并确认设备码，此处会自动更新。",
              "Sign in and confirm the device code in your browser. This dialog updates automatically.",
            )}</p>
            <div class="device-code">
              <code>{login().userCode}</code>
              <IconButton icon={copied() ? Check : Copy} label={copied() ? t("已复制", "Copied") : t("复制设备码", "Copy device code")}
                onClick={() => {
                  const manual = () => setError(t("复制失败，可以选中设备码手动复制。", "Select the device code to copy it manually."));
                  if (!navigator.clipboard) return manual();
                  void navigator.clipboard.writeText(login().userCode).then(() => setCopied(true), manual);
                }} />
            </div>
            <div class="form-footer">
              <button disabled={busy()} onClick={close}>{t("取消登录", "Cancel sign-in")}</button>
              <a class="primary runner-browser-link" href={login().verificationUrl} target="_blank"
                rel="noopener noreferrer" onClick={(event) => {
                  if (native) {
                    event.preventDefault();
                    void openUrl(login().verificationUrl).catch((error) => setError(connectionError(error).message));
                  }
                }}>
                {t("在浏览器继续", "Continue in browser")} <ExternalLink size={13} />
              </a>
            </div>
          </>
        )}
      </Show>
      <Switch>
        <Match when={state().status === "starting"}>
          <p class="runner-dialog-note" role="status">{p.runner.isolationMode === "host"
            ? t("正在检查宿主机登录状态…", "Checking host sign-in…")
            : t("正在获取设备码…", "Requesting a device code…")}</p>
        </Match>
        <Match when={state().status === "ready"}>
          <p class="runner-dialog-note" role="status">{t(`${runnerName(p.runner)} 已连接。`, `${runnerName(p.runner)} connected.`)}</p>
          <div class="form-footer">
            <button class="primary" disabled={busy()} onClick={() => void use()}>
              {p.use ? t(`切换为 ${runnerName(p.runner)}`, `Switch to ${runnerName(p.runner)}`) : t("完成", "Done")}
            </button>
          </div>
        </Match>
        <Match when={state().status === "failed" || state().status === "idle"}>
          <Show when={!error()}><p class="runner-dialog-note" role="status">{t(
            "登录未完成。请重新获取设备码。", "Sign-in did not complete. Request a new device code.",
          )}</p></Show>
          <Show when={!error() && p.runner.kind === "codex-app-server"}>
            <p class="runner-dialog-note">{t(
              "在 ChatGPT 安全设置中启用设备码登录后重试。",
              "Enable device code login in ChatGPT security settings before retrying.",
            )}</p>
          </Show>
          <div class="form-footer">
            <button class="primary" disabled={busy()} onClick={() => {
              setState({ status: "starting" });
              void request("POST");
            }}>{t("重试", "Retry")}</button>
          </div>
        </Match>
      </Switch>
      <Show when={error()}><p class="error" role="alert">{error()}</p></Show>
    </Modal>
  );
}
