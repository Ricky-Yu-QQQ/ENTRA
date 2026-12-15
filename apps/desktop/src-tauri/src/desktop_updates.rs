use crate::daemon::Daemon;
use semver::Version;
use std::time::Duration;
#[cfg(target_os = "macos")]
use std::{ffi::OsStr, path::Path};
use tauri::{ipc::Channel, utils::config::Config, AppHandle, Runtime, State};
use tauri_plugin_updater::{Error, RemoteRelease, Update, Updater, UpdaterExt};
use tokio::sync::Mutex;

#[derive(Default)]
pub(crate) struct DesktopUpdates(Mutex<Option<Update>>);

#[derive(serde::Serialize)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(crate) enum DesktopUpdateCheck {
    Current,
    ReleaseUnavailable,
    Available { version: String, can_install: bool },
}

#[derive(serde::Serialize)]
#[serde(tag = "phase", rename_all = "camelCase")]
pub(crate) enum DesktopUpdateProgress {
    Downloading { percent: Option<u8> },
    Verifying,
    Installing,
}

fn allows_install(config: &Config, dev: bool, packaged: impl FnOnce() -> bool) -> bool {
    let has_key = config
        .plugins
        .0
        .get("updater")
        .and_then(|config| config.get("pubkey"))
        .and_then(|key| key.as_str())
        .is_some_and(|key| !key.trim().is_empty());
    !dev && has_key && packaged()
}

#[cfg(target_os = "macos")]
fn macos_bundle(executable: &Path) -> bool {
    let mut parents = executable.ancestors().skip(1);
    parents.next().and_then(|path| path.file_name()) == Some(OsStr::new("MacOS"))
        && parents.next().and_then(|path| path.file_name()) == Some(OsStr::new("Contents"))
        && parents.next().and_then(|path| path.extension()) == Some(OsStr::new("app"))
}

fn can_install(app: &AppHandle<impl Runtime>) -> bool {
    allows_install(app.config(), tauri::is_dev(), || {
        #[cfg(target_os = "linux")]
        {
            use std::path::Path;
            use tauri::utils::{config::BundleType, platform::bundle_type};
            use tauri::Manager;
            bundle_type() == Some(BundleType::AppImage)
                && app
                    .env()
                    .appimage
                    .as_ref()
                    .is_some_and(|path| Path::new(path).is_file())
        }
        #[cfg(target_os = "macos")]
        {
            tauri::utils::platform::current_exe()
                .ok()
                .is_some_and(|path| macos_bundle(&path))
        }
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        {
            false
        }
    })
}

fn stable_upgrade(current: Version, release: RemoteRelease) -> bool {
    release.version.pre.is_empty() && release.version > current
}

fn updater(app: &AppHandle<impl Runtime>) -> Result<Updater, Error> {
    app.updater_builder()
        .version_comparator(stable_upgrade)
        .timeout(Duration::from_secs(15))
        .configure_client(|client| {
            client
                .https_only(true)
                .connect_timeout(Duration::from_secs(6))
                .read_timeout(Duration::from_secs(30))
        })
        .build()
}

#[tauri::command]
pub(crate) async fn desktop_update_check<R: Runtime>(
    app: AppHandle<R>,
    updates: State<'_, DesktopUpdates>,
) -> Result<DesktopUpdateCheck, String> {
    let mut selected = updates.0.try_lock().map_err(|error| error.to_string())?;
    let result = updater(&app)
        .map_err(|error| error.to_string())?
        .check()
        .await;
    record_check(&mut selected, result, || can_install(&app))
}

fn record_check(
    selected: &mut Option<Update>,
    result: Result<Option<Update>, Error>,
    can_install: impl FnOnce() -> bool,
) -> Result<DesktopUpdateCheck, String> {
    match result {
        Ok(Some(update)) => {
            let available = DesktopUpdateCheck::Available {
                version: update.version.clone(),
                can_install: can_install(),
            };
            *selected = Some(update);
            Ok(available)
        }
        Ok(None) => {
            *selected = None;
            Ok(DesktopUpdateCheck::Current)
        }
        Err(Error::ReleaseNotFound) => {
            *selected = None;
            Ok(DesktopUpdateCheck::ReleaseUnavailable)
        }
        Err(error) => Err(error.to_string()),
    }
}

#[tauri::command]
pub(crate) async fn desktop_update_install<R: Runtime>(
    app: AppHandle<R>,
    updates: State<'_, DesktopUpdates>,
    daemon: State<'_, Daemon>,
    version: String,
    progress: Channel<DesktopUpdateProgress>,
) -> Result<(), String> {
    if !can_install(&app) {
        return Err("In-app installation requires a signed macOS app or Linux AppImage".into());
    }
    updates
        .install(&daemon, &version, &progress, || app.request_restart())
        .await
}

impl DesktopUpdates {
    async fn install(
        &self,
        daemon: &Daemon,
        version: &str,
        progress: &Channel<DesktopUpdateProgress>,
        restart: impl FnOnce(),
    ) -> Result<(), String> {
        let selected = self.0.try_lock().map_err(|error| error.to_string())?;
        let update = selected_update(selected.as_ref(), version)?;
        let bytes = download_update(update, progress).await?;
        let update = update.clone();
        finish_install(
            daemon,
            progress,
            move || update.install(bytes).map_err(|error| error.to_string()),
            restart,
        )
        .await
    }
}

async fn download_update(
    update: &Update,
    progress: &Channel<DesktopUpdateProgress>,
) -> Result<Vec<u8>, String> {
    for attempt in 0..=2 {
        let mut received = 0u64;
        let mut last_percent = None;
        let mut verifying = false;
        let _ = progress.send(DesktopUpdateProgress::Downloading { percent: None });
        let error = match update
            .download(
                |chunk, total| {
                    report_download(progress, &mut received, &mut last_percent, chunk, total)
                },
                || {
                    verifying = true;
                    let _ = progress.send(DesktopUpdateProgress::Verifying);
                },
            )
            .await
        {
            Ok(bytes) => return Ok(bytes),
            Err(_) if verifying => return Err("Update signature verification failed".into()),
            Err(error) => error,
        };
        let (retry, detail) = download_failure(error);
        if !retry || attempt == 2 {
            return Err(detail);
        }
        tokio::time::sleep(Duration::from_secs(1 << attempt)).await;
    }
    unreachable!()
}

// Only return the category or status. Redirect URLs can contain signed parameters.
fn download_failure(error: Error) -> (bool, String) {
    let status = match error {
        Error::Reqwest(e) if e.is_timeout() => return (true, "Download timed out".into()),
        Error::Reqwest(e) if e.is_connect() => return (true, "Download connection failed".into()),
        Error::Reqwest(e) if e.status().is_none() => {
            return (
                e.is_request() || e.is_body() || e.is_decode(),
                "Download transfer failed".into(),
            )
        }
        Error::Reqwest(e) => e.status().map(|s| s.as_u16()),
        Error::Network(message) => message
            .strip_prefix("Download request failed with status: ")
            .and_then(|s| s.split_whitespace().next()?.parse::<u16>().ok()),
        _ => None,
    };
    match status {
        Some(code) => (
            matches!(code, 408 | 500 | 502..=504),
            format!("Download request failed with status: {code}"),
        ),
        None => (false, "Download request failed".into()),
    }
}

fn selected_update<'a>(update: Option<&'a Update>, version: &str) -> Result<&'a Update, String> {
    update
        .filter(|update| update.version == version)
        .ok_or_else(|| "Check for updates again before installing".into())
}

fn report_download(
    progress: &Channel<DesktopUpdateProgress>,
    received: &mut u64,
    last_percent: &mut Option<u8>,
    chunk: usize,
    total: Option<u64>,
) {
    *received = received.saturating_add(chunk as u64);
    let percent = total
        .filter(|total| *total > 0)
        .map(|total| (received.saturating_mul(100) / total).min(100) as u8);
    if percent != *last_percent {
        *last_percent = percent;
        let _ = progress.send(DesktopUpdateProgress::Downloading { percent });
    }
}

async fn finish_install(
    daemon: &Daemon,
    progress: &Channel<DesktopUpdateProgress>,
    install: impl FnOnce() -> Result<(), String> + Send + 'static,
    restart: impl FnOnce(),
) -> Result<(), String> {
    daemon.prepare_exit().await?;
    let _ = progress.send(DesktopUpdateProgress::Installing);
    let installed = tauri::async_runtime::spawn_blocking(install)
        .await
        .map_err(|error| error.to_string())
        .and_then(std::convert::identity);
    if let Err(error) = installed {
        if let Err(recovery) = daemon.recover_after_update_failure().await {
            return Err(format!("{error}\n守护进程恢复失败：{recovery}"));
        }
        return Err(error);
    }
    restart();
    Ok(())
}

#[cfg(test)]
#[path = "tests/desktop_updates.rs"]
mod tests;
