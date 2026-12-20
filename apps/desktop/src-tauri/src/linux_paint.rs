// WebKitGTK's GPU overflow painting can exhaust sync_file descriptors on
// NVIDIA/X11. Do not change Wayland, secondary GPUs or explicit user choices.
fn needs_cpu(
    session: Option<&str>,
    backend: Option<&str>,
    wayland: bool,
    x11: bool,
    pci: &std::path::Path,
) -> bool {
    let uses_x11 = match backend.filter(|value| !value.is_empty()) {
        Some(name) => name == "x11",
        None => session.map_or(x11 && !wayland, |name| name == "x11"),
    };
    uses_x11
        && std::fs::read_dir(pci)
            .into_iter()
            .flatten()
            .flatten()
            .any(|device| {
                let path = device.path();
                std::fs::read_to_string(path.join("boot_vga")).is_ok_and(|s| s.trim() == "1")
                    && std::fs::read_link(path.join("driver")).is_ok_and(|p| p.ends_with("nvidia"))
            })
}

#[cfg(target_os = "linux")]
pub fn configure() {
    use std::env::{set_var, var, var_os};
    const OPTION: &str = "WEBKIT_SKIA_ENABLE_CPU_RENDERING";
    if var_os(OPTION).is_none()
        && needs_cpu(
            var("XDG_SESSION_TYPE").ok().as_deref(),
            var("GDK_BACKEND").ok().as_deref(),
            var_os("WAYLAND_DISPLAY").is_some(),
            var_os("DISPLAY").is_some(),
            std::path::Path::new("/sys/bus/pci/devices"),
        )
    {
        set_var(OPTION, "1");
    }
}

#[cfg(all(test, unix))]
#[test]
fn limits_workaround_to_primary_nvidia_x11() {
    let root = std::env::temp_dir().join(format!("entra-pci-{}", std::process::id()));
    let device = root.join("gpu");
    std::fs::create_dir_all(&device).unwrap();
    std::os::unix::fs::symlink("../../drivers/nvidia", device.join("driver")).unwrap();
    std::fs::write(device.join("boot_vga"), "0").unwrap();
    assert!(!needs_cpu(Some("x11"), None, false, true, &root));
    std::fs::write(device.join("boot_vga"), "1\n").unwrap();
    assert!(needs_cpu(Some("x11"), None, false, true, &root));
    assert!(!needs_cpu(Some("wayland"), None, true, true, &root));
    assert!(!needs_cpu(Some("x11"), Some("wayland"), false, true, &root));
    std::fs::remove_dir_all(root).unwrap();
}

fn reload_allowed(previous: Option<std::time::Instant>, now: std::time::Instant) -> bool {
    previous.is_none_or(|last| now.duration_since(last) >= std::time::Duration::from_secs(60))
}

#[cfg(target_os = "linux")]
pub fn watch(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    use std::{cell::Cell, time::Instant};
    use tauri_plugin_dialog::DialogExt;
    use webkit2gtk::{HardwareAccelerationPolicy, SettingsExt, WebViewExt};
    let parent = window.clone();
    window.with_webview(move |platform| {
        let last = Cell::new(None);
        platform
            .inner()
            .connect_web_process_terminated(move |view, reason| {
                eprintln!("WebKit renderer terminated: {reason:?}");
                let now = Instant::now();
                if reload_allowed(last.replace(Some(now)), now) {
                    if std::env::var_os("WEBKIT_DISABLE_COMPOSITING_MODE").is_none() {
                        if let Some(settings) = view.settings() {
                            settings.set_hardware_acceleration_policy(
                                HardwareAccelerationPolicy::Never,
                            );
                        }
                    }
                    view.reload();
                } else {
                    let retry = parent.clone();
                    parent
                        .dialog()
                        .message("页面进程连续退出。是否重新加载？恢复后请核对助手创建结果。")
                        .buttons(tauri_plugin_dialog::MessageDialogButtons::OkCancel)
                        .title("ENTRA")
                        .show(move |confirmed| {
                            if confirmed {
                                let _ = retry.reload();
                            }
                        });
                }
            });
    })
}

#[cfg(test)]
#[test]
fn renderer_recovery_requires_confirmation_on_repeated_crashes() {
    let now = std::time::Instant::now();
    assert!(reload_allowed(None, now));
    assert!(!reload_allowed(
        Some(now),
        now + std::time::Duration::from_secs(5)
    ));
    assert!(reload_allowed(
        Some(now),
        now + std::time::Duration::from_secs(60)
    ));
}
