fn main() {
    const COMMANDS: &[&str] = &[
        "connection_info",
        "connect",
        "api_request",
        "save_artifact",
        "pick_runner_executable",
        "stream_events",
        "close_stream",
    ];
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)),
    )
    .expect("Could not build ENTRA desktop");
}
