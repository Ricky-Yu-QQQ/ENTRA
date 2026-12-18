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
