import { getVersion } from "@tauri-apps/api/app";
import { openUrl } from "@tauri-apps/plugin-opener";
import { createSignal, Match, onCleanup, onMount, Show, Switch } from "solid-js";
import {
  checkDesktopUpdate, installDesktopUpdate, native, restartLocalDaemon,
  type DaemonStatus, type DesktopUpdateCheck, type DesktopUpdateProgress,
} from "./api";
import { CircleAlert, CloudDownload, Cpu, ExternalLink } from "./icons";
import { read, save, t } from "./preferences";
import { DownloadProgress, UpdateNotice } from "./ui";
import { WorkspaceBrandIcon } from "./workspace-brand";

const releasesUrl = "https://github.com/Ricky-Yu-QQQ/ENTRA/releases/latest";
const dismissedKey = "desktop-update-dismissed";
const initialCheckDelay = 12_000;
const checkInterval = 60 * 60_000;
const daemonBusy = "local-daemon-busy";
const waitForLocalWork = () => t("本机仍有任务或对话在运行。请完成或取消后重试。",
  "Local work is still running. Finish or cancel it, then try again.");

export function createDesktopUpdates() {
  const [version, setVersion] = createSignal("");
  const [result, setResult] = createSignal<DesktopUpdateCheck>();
  const [checking, setChecking] = createSignal(false);
  const [progress, setProgress] = createSignal<DesktopUpdateProgress>();
  const [error, setError] = createSignal<{ action: "check" | "install" | "open"; detail: string }>();
  const [daemon, setDaemon] = createSignal<DaemonStatus>();
  const [restartingDaemon, setRestartingDaemon] = createSignal(false);
  const daemonNeedsAttention = () => {
    const status = daemon();
    return !!(status?.canRestart || (status?.version && version() && status.version !== version()));
  };
  const [dismissed, setDismissed] = createSignal(read(dismissedKey));
  const available = () => {
    const update = result();
    return update?.status === "available" ? update : undefined;
  };
  const reminder = () => {
    const update = available();
    return update && dismissed() !== update.version ? update.version : undefined;
  };

  async function check(manual = false) {
    if (!native || checking() || progress()) return;
    setChecking(true);
    if (manual) setError(undefined);
    try {
      setResult(await checkDesktopUpdate());
      if (error()?.action === "check") setError(undefined);
    } catch (cause) {
      if (manual) setError({ action: "check", detail: String(cause) });
    } finally {
      setChecking(false);
    }
  }
  async function openRelease() {
    try {
      await openUrl(releasesUrl);
    } catch (cause) {
      setError({ action: "open", detail: String(cause) });
    }
  }
  async function apply() {
    const update = available();
    if (!native || !update || checking() || progress() || restartingDaemon()) return;
    setError(undefined);
    if (!update.canInstall) {
      await openRelease();
      return;
    }
    setProgress({ phase: "downloading", percent: null });
    try {
      await installDesktopUpdate(update.version, setProgress);
    } catch (cause) {
      setError({ action: "install", detail: String(cause).replace(/https?:\/\/\S+/gu, "[URL]") });
      setProgress(undefined);
    }
  }
  async function restartDaemon() {
    const current = daemon();
    if (!current?.canRestart || restartingDaemon() || progress()) return;
    setRestartingDaemon(true);
    try {
      setDaemon(await restartLocalDaemon());
    } catch (cause) {
      setDaemon({ ...current, restartError: String(cause) });
    } finally {
      setRestartingDaemon(false);
    }
  }
  function dismiss(updateVersion: string) {
    setDismissed(updateVersion);
    save(dismissedKey, updateVersion);
  }
  onMount(() => {
    if (!native) return;
    void getVersion().then(setVersion).catch(() => undefined);
    const first = window.setTimeout(() => void check(), initialCheckDelay);
    const interval = window.setInterval(() => void check(), checkInterval);
    onCleanup(() => {
      window.clearTimeout(first);
      window.clearInterval(interval);
    });
  });

  return { version, result, checking, progress, error, available, reminder, check, apply, openRelease, dismiss,
    daemon, setDaemon, daemonNeedsAttention, restartingDaemon, restartDaemon };
}

export type DesktopUpdates = ReturnType<typeof createDesktopUpdates>;

function progressLabel(progress: DesktopUpdateProgress) {
  if (progress.phase === "verifying") return t("正在校验更新签名…", "Verifying update signature…");
  if (progress.phase === "installing") return t("正在安装，即将重启 ENTRA…", "Installing and restarting ENTRA…");
  return t("正在下载更新…", "Downloading update…");
}

export function DesktopUpdateNotice(p: { version: string; progress?: DesktopUpdateProgress; open(): void; dismiss(): void }) {
  const detail = () => {
    const current = p.progress;
    if (current?.phase === "downloading" && current.percent != null) return t(`正在下载 ${current.percent}%`, `Downloading ${current.percent}%`);
    if (current) return progressLabel(current);
    return t(`${p.version} 可更新`, `${p.version} is available`);
  };
  return (
    <UpdateNotice icon={<CloudDownload size={18} aria-hidden="true" />} title="ENTRA" detail={detail()}
      action={t("查看更新", "View")} open={p.open}
      dismissLabel={t("关闭桌面更新提醒", "Dismiss desktop update reminder")} dismiss={p.dismiss} />
  );
}

export function DesktopUpdateSettings(p: { updates: DesktopUpdates }) {
  const updates = p.updates;
  const downloadBlocked = () => {
    const error = updates.error();
    return error?.action === "install" && /Download request failed with status: (?:403|429)\b/u.test(error.detail);
  };
  const percent = () => {
    const progress = updates.progress();
    return progress?.phase === "downloading" ? progress.percent ?? undefined : undefined;
  };
  const status = () => {
    const progress = updates.progress();
    const update = updates.available();
    if (progress) return progressLabel(progress);
    if (updates.checking()) return t("正在检查更新…", "Checking for updates…");
    if (update) return t(`${update.version} 可更新`, `${update.version} is available`);
    if (updates.result()?.status === "current") return t("当前已是最新版本", "You're up to date");
    if (updates.result()?.status === "releaseUnavailable") return t("暂未获取到桌面发布清单", "Desktop release manifest unavailable");
    return "";
  };
  return (
    <>
      <div class="page-heading"><h1>{t("桌面更新", "Desktop updates")}</h1></div>
      <div class="settings-group desktop-updates">
        <div class="setting">
          <WorkspaceBrandIcon />
          <div class="update-copy">
            <strong>{t("桌面端", "Desktop")} <Show when={updates.version()}>{(version) => version()}</Show></strong>
            <small role="status" classList={{ "update-available": !!updates.available() && !updates.progress() }}>{status()}</small>
            <Show when={updates.progress()?.phase === "downloading"}>
              <DownloadProgress percent={percent()} />
            </Show>
          </div>
          <div class="desktop-update-actions">
            <button type="button" disabled={updates.checking() || !!updates.progress()} onClick={() => void updates.check(true)}>
              {t("检查更新", "Check for updates")}
            </button>
            <Show when={updates.available()}>{(update) => (
              <button type="button" class="primary" disabled={updates.checking() || !!updates.progress() || updates.restartingDaemon()}
                onClick={() => void updates.apply()}>
                {update().canInstall ? t("更新并重启", "Update and restart") : t("查看发行版", "View release")}
              </button>
            )}</Show>
          </div>
          <Show when={updates.error()}>{(error) => (
            <div class="update-error">
              <CircleAlert size={16} aria-hidden="true" />
              <p role="alert">
                <Switch>
                  <Match when={error().detail === daemonBusy}>{waitForLocalWork()}</Match>
                  <Match when={error().action === "check"}>{t("检查更新失败。", "Could not check for updates.")}</Match>
                  <Match when={downloadBlocked()}>{t("GitHub 拒绝下载更新包，可能触发了访问限流。", "GitHub refused the download. Its request limit may have been reached.")}</Match>
                  <Match when={error().detail === "Update signature verification failed"}>{t("更新包验签失败，已停止安装。", "Signature verification failed. Installation stopped.")}</Match>
                  <Match when={error().action === "install" && /^(Download |error sending request)/iu.test(error().detail)}>{t("更新包下载失败，请检查网络后重试。", "Download failed. Check your connection and retry.")}</Match>
                  <Match when={error().action === "install"}>{t("更新安装失败。", "Could not install the update.")}</Match>
                  <Match when={error().action === "open"}>{t("无法打开发布页面。", "Could not open the release page.")}</Match>
                </Switch>
                <Show when={error().detail !== daemonBusy}> <small>{error().detail}</small></Show>
              </p>
              <Show when={downloadBlocked()}>
                <button type="button" onClick={() => void updates.openRelease()}>
                  {t("查看发行版", "View release")} <ExternalLink size={14} aria-hidden="true" />
                </button>
              </Show>
            </div>
          )}</Show>
        </div>
        <Show when={updates.daemon()}>{(daemon) => (
          <div class="setting">
            <span class="daemon-icon"><Cpu size={18} aria-hidden="true" /></span>
            <div class="update-copy">
              <strong>{t("本机守护进程", "Local daemon")} {daemon().version || t("版本未知", "Unknown version")}</strong>
              <Show when={updates.daemonNeedsAttention()}>
                <small role="status">
                  {updates.restartingDaemon() ? t("正在重启守护进程…", "Restarting the daemon…")
                    : daemon().restartError === daemonBusy ? waitForLocalWork()
                    : daemon().restartError || (daemon().canRestart
                      ? t("重启后将使用新版守护进程。", "Restart to use the new daemon.")
                      : t("工作区正使用独立启动的守护进程。", "This workspace uses a separately started daemon."))}
                </small>
              </Show>
            </div>
            <Show when={daemon().canRestart}>
              <button type="button" disabled={updates.restartingDaemon() || !!updates.progress()} onClick={() => void updates.restartDaemon()}>
                {t("重启守护进程", "Restart daemon")}
              </button>
            </Show>
          </div>
        )}</Show>
      </div>
    </>
  );
}
