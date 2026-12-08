#[cfg(target_os = "macos")]
use std::ffi::OsStr;
use std::time::Duration;
use tauri::{ipc::Channel, AppHandle, State};
use tauri_plugin_updater::{Error, Update, UpdaterExt};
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

fn can_install(app: &AppHandle) -> bool {
    let has_key = app
        .config()
        .plugins
        .0
        .get("updater")
        .and_then(|config| config.get("pubkey"))
        .and_then(|key| key.as_str())
        .is_some_and(|key| !key.trim().is_empty());
    if tauri::is_dev() || !has_key {
        return false;
    }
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
            .is_some_and(|path| {
                let mut parents = path.ancestors().skip(1);
                parents.next().and_then(|path| path.file_name()) == Some(OsStr::new("MacOS"))
                    && parents.next().and_then(|path| path.file_name())
                        == Some(OsStr::new("Contents"))
                    && parents.next().and_then(|path| path.extension()) == Some(OsStr::new("app"))
            })
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        false
    }
}

#[tauri::command]
pub(crate) async fn desktop_update_check(
    app: AppHandle,
    updates: State<'_, DesktopUpdates>,
) -> Result<DesktopUpdateCheck, String> {
    let mut selected = updates.0.try_lock().map_err(|error| error.to_string())?;
    let updater = app
        .updater_builder()
        .version_comparator(|current, release| {
            release.version.pre.is_empty() && release.version > current
        })
        .timeout(Duration::from_secs(15))
        .configure_client(|client| {
            client
                .https_only(true)
                .connect_timeout(Duration::from_secs(6))
                .read_timeout(Duration::from_secs(30))
        })
        .build()
        .map_err(|error| error.to_string())?;
    match updater.check().await {
        Ok(Some(update)) => {
            let available = DesktopUpdateCheck::Available {
                version: update.version.clone(),
                can_install: can_install(&app),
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
pub(crate) async fn desktop_update_install(
    app: AppHandle,
    updates: State<'_, DesktopUpdates>,
    version: String,
    progress: Channel<DesktopUpdateProgress>,
) -> Result<(), String> {
    if !can_install(&app) {
        return Err("In-app installation requires a signed macOS app or Linux AppImage".into());
    }
    let selected = updates.0.try_lock().map_err(|error| error.to_string())?;
    let update = selected
        .as_ref()
        .filter(|update| update.version == version)
        .ok_or("Check for updates again before installing")?;
    let mut received = 0u64;
    let mut last_percent = None;
    let _ = progress.send(DesktopUpdateProgress::Downloading { percent: None });
    let bytes = update
        .download(
            |chunk, total| {
                received = received.saturating_add(chunk as u64);
                let percent = total
                    .filter(|total| *total > 0)
                    .map(|total| (received.saturating_mul(100) / total).min(100) as u8);
                if percent != last_percent {
                    last_percent = percent;
                    let _ = progress.send(DesktopUpdateProgress::Downloading { percent });
                }
            },
            || {
                let _ = progress.send(DesktopUpdateProgress::Verifying);
            },
        )
        .await
        .map_err(|error| error.to_string())?;
    let _ = progress.send(DesktopUpdateProgress::Installing);
    let update = update.clone();
    tauri::async_runtime::spawn_blocking(move || update.install(bytes))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())?;
    app.request_restart();
    Ok(())
}
