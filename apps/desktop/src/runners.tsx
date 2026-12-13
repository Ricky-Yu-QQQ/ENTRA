import { Match, Show, Switch, createResource, createSignal, onCleanup, onMount } from "solid-js";
import { Check, Copy, ExternalLink, RotateCcw } from "./icons";
import { openUrl } from "@tauri-apps/plugin-opener";
import { RunnerLoginSchema, type Agent, type ConversationRuntime, type ProviderProfile, type RunnerLogin } from "@entra/contracts";
import { ApiError, api, apiAt, native, pickRunnerExecutable } from "./api";
import { t } from "./preferences";
import { IconButton, Modal } from "./ui";

import { reasoningLabel, RuntimeModelPicker, type RuntimeSelection } from "./runtime-model-picker";
import { createRuntimeCatalog, type RuntimeCatalog } from "./runtime-catalog";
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
  const title = t(`配置 ${runnerName(p.runner)} CLI`, `Configure ${runnerName(p.runner)} CLI`);

  async function save(selection: { command: string | null }) {
    if (busy()) return;
    setBusy(true);
    setError("");
    try {
      await api(`providers/${encodeURIComponent(p.runner.id)}/executable`, "PATCH", selection);
      await p.configured();
      p.close();
    } catch (err) {
      if (err instanceof ApiError && err.status === 422) {
        setError(t("请选择守护进程主机上的有效可执行文件。", "Choose a valid executable on the daemon host."));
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
        </div>
        <Show when={error()}><p class="error" role="alert">{error()}</p></Show>
        <Show when={busy()}><p class="runner-dialog-note" role="status">{t("正在配置并检查运行时…", "Configuring and checking the runtime…")}</p></Show>
        <footer class="form-footer">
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
  value: Pick<Agent, "providerId" | "modelName" | "reasoningEffort">;
  runners: readonly ProviderProfile[];
  catalog: RuntimeCatalog;
  hostId?: string;
  trigger: HTMLButtonElement;
  source: "chat" | "details";
  conversation?: { overridden: boolean };
  close(): void;
  use(choice: ConversationRuntime | null): Promise<void>;
  details?(id?: string): void;
}) {
  const [choice, setChoice] = createSignal<RuntimeSelection>({
    providerId: p.value.providerId,
    modelName: p.value.modelName ?? "",
    reasoningEffort: p.value.reasoningEffort ?? "",
  });
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [remoteRunners, { refetch }] = createResource(() => p.hostId, async (hostId) => {
    try { return (await apiAt<{ providers: ProviderProfile[] }>(hostId, "providers")).providers; }
    catch { return null; }
  });
  const remoteCatalog = p.hostId && createRuntimeCatalog(() => remoteRunners() ?? [],
    (id) => apiAt<{ models: unknown }>(p.hostId!, `providers/${encodeURIComponent(id)}/models`));
  const catalog = remoteCatalog || p.catalog;
  const [bounds, setBounds] = createSignal(p.trigger.getBoundingClientRect());
  const [viewport, setViewport] = createSignal([window.innerWidth, window.innerHeight]);
  onMount(() => {
    const resize = () => {
      setBounds(p.trigger.getBoundingClientRect());
      setViewport([window.innerWidth, window.innerHeight]);
    };
    window.addEventListener("resize", resize);
    onCleanup(() => window.removeEventListener("resize", resize));
  });
  onCleanup(() => {
    const trigger = p.trigger;
    queueMicrotask(() => { if (trigger.isConnected) trigger.focus({ preventScroll: true }); });
  });
  const anchor = () => {
    const [width, height] = viewport();
    const { right, top, bottom } = bounds();
    const above = top - 16, below = height - bottom - 16;
    const upward = below < Math.min(380, above);
    return {
      right: `${Math.max(16, width - Math.max(right, Math.min(384, width - 16)))}px`,
      top: upward ? "auto" : `${bottom + 6}px`,
      bottom: upward ? `${height - top + 6}px` : "auto",
      "max-height": `${Math.max(0, upward ? above : below)}px`,
    };
  };
  const model = () => catalog.entries[choice().providerId]?.models?.find(({ id }) => id === choice().modelName);
  const levels = () => model()?.reasoningEfforts ?? [];
  const effortIndex = () => Math.max(0, levels().findIndex((value) => value === (choice().reasoningEffort || model()?.defaultReasoningEffort)));
  const changed = () => Boolean(choice().modelName) && (
    choice().providerId !== p.value.providerId || choice().modelName !== p.value.modelName ||
    choice().reasoningEffort !== (p.value.reasoningEffort ?? "") || (p.conversation && !p.conversation.overridden && !!model())
  );
  async function use(selection: ConversationRuntime | null) {
    if (busy()) return;
    setBusy(true);
    setError("");
    try {
      await p.use(selection);
      p.close();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal class={`runner-picker-dialog runner-picker-${p.source}`} style={anchor()}
      title={t("切换运行时", "Switch runtime")} showHeader={false} close={() => !busy() && p.close()}>
      <Switch>
        <Match when={remoteRunners.loading}>
          <p class="runtime-picker-empty" role="status">{t("正在读取主机运行时…", "Loading host runtimes…")}</p>
        </Match>
        <Match when={remoteRunners() === null}>
          <div class="runtime-picker-empty runtime-catalog-error" role="status">
            <span>{t("读取主机运行时失败。", "Could not load host runtimes.")}</span>
            <button type="button" onClick={() => void refetch()}>{t("重试", "Retry")}</button>
          </div>
        </Match>
        <Match when={!p.hostId || remoteRunners()}>
          <RuntimeModelPicker runtimes={remoteRunners() ?? p.runners} catalog={catalog} value={choice()} change={setChoice} manage={p.details}
            capsule disabled={busy()} />
        </Match>
      </Switch>
      <Show when={levels().length > 1}>
        <div class="runner-effort-slider">
          <input type="range" min="0" max={levels().length - 1} step="1" value={effortIndex()} disabled={busy()}
            style={{ "--effort-progress": `${effortIndex() / (levels().length - 1) * 100}%` }}
            aria-label={t("推理强度", "Reasoning effort")} aria-valuetext={reasoningLabel(levels()[effortIndex()])}
            onInput={(event) => setChoice({ ...choice(), reasoningEffort: levels()[Number(event.currentTarget.value)] })} />
          <IconButton icon={RotateCcw} label={t("重置推理强度", "Reset reasoning effort")} disabled={busy()}
            onClick={() => setChoice({ ...choice(), reasoningEffort: model()?.defaultReasoningEffort ?? "" })} />
        </div>
      </Show>
      <Show when={error()}><p class="error" role="alert">{error()}</p></Show>
      <footer>
        <Show when={p.conversation?.overridden}>
          <button type="button" disabled={busy()} onClick={() => void use(null)}>{t("使用 Bot 默认", "Use Bot default")}</button>
        </Show>
        <button type="button" onClick={p.close} disabled={busy()}>{t("取消", "Cancel")}</button>
        <button class="primary" type="button" disabled={!changed() || busy()}
          onClick={() => void use({ ...choice(), reasoningEffort: choice().reasoningEffort || null })}>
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
  const [code, setCode] = createSignal("");
  const pending = () => {
    const login = state();
    return login.status === "pending" || login.status === "authorization" ? login : undefined;
  };

  const deviceCode = () => {
    const current = state();
    return current.status === "pending" ? current.userCode : undefined;
  };

  async function request(method: "GET" | "POST" | "DELETE", submission?: { attemptId: string; code: string }) {
    clearTimeout(timer);
    const current = ++generation;
    if (method !== "GET") {
      setBusy(true);
      setError("");
      setCopied(false);
      setCode("");
    }
    try {
      const next = RunnerLoginSchema.parse(await api(resource, method, submission));
      if (current !== generation) return;
      if (method === "DELETE") {
        if (next.status === "ready") await p.refresh();
        p.close();
        return;
      }
      const previous = state();
      if (previous.status === "authorization" && (next.status !== "authorization" || previous.attemptId !== next.attemptId)) {
        setCode("");
      }
      setState(next);
      if (next.status === "ready") await p.refresh();
      if (next.status === "pending" || next.status === "authorization" || next.status === "starting") {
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
            <Show when={login().status === "authorization"}>
              <p class="runner-dialog-note">{t("在浏览器里登录 Google，复制授权页显示的授权码并粘贴到下方。",
                "Sign in with Google in your browser, then paste the authorization code below.")}</p>
            </Show>
            <Show when={deviceCode()}>
              {(userCode) => <>
                <p class="runner-dialog-note">{t(
                  "在浏览器登录并确认设备码，此处会自动更新。",
                  "Sign in and confirm the device code in your browser. This dialog updates automatically.",
                )}</p>
                <div class="device-code">
                  <code>{userCode()}</code>
                  <IconButton icon={copied() ? Check : Copy} label={copied() ? t("已复制", "Copied") : t("复制设备码", "Copy device code")}
                    onClick={() => {
                      const manual = () => setError(t("复制失败，可以选中设备码手动复制。", "Select the device code to copy it manually."));
                      if (!navigator.clipboard) return manual();
                      void navigator.clipboard.writeText(userCode()).then(() => setCopied(true), manual);
                    }} />
                </div>
              </>}
            </Show>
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
            <Show when={login().status === "authorization"}>
              <form onSubmit={(event) => {
                event.preventDefault();
                const current = login();
                if (current.status === "authorization" && code().trim() && !busy()) {
                  void request("POST", { attemptId: current.attemptId, code: code().trim() });
                }
              }}>
                <label class="field">{t("Google 授权码", "Google authorization code")}
                  <input type="password" autocomplete="off" spellcheck={false} maxLength={2048} value={code()}
                    onInput={(event) => setCode(event.currentTarget.value)} />
                </label>
                <div class="form-footer">
                  <button class="primary" disabled={busy() || !code().trim()}>{t("提交授权码", "Submit code")}</button>
                </div>
              </form>
            </Show>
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
          <Show when={!error()}><p class="runner-dialog-note" role="status">{p.runner.kind === "antigravity-acp"
            ? t("Google 登录未完成，请重试。", "Google sign-in did not complete. Try again.")
            : t("登录未完成。请重新获取设备码。", "Sign-in did not complete. Request a new device code.")}</p></Show>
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
