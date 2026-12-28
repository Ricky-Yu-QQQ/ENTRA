fn main() {
    // The Tauri context embeds icons when compiling the desktop binary.
    println!("cargo:rerun-if-changed=icons");
    const COMMANDS: &[&str] = &[
        "notify_background",
        "notification_denied",
        "connection_info",
        "connect",
        "restart_daemon",
        "api_request",
        "save_artifact",
        "read_clipboard_image",
        "pick_runner_executable",
        "stream_events",
        "close_stream",
        "open_file_with_system",
        "reveal_file_in_manager",
        "desktop_update_check",
        "desktop_update_install",
    ];
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)),
    )
    .expect("Could not build ENTRA desktop");
}
