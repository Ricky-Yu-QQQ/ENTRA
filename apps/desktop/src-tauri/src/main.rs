#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod daemon;
mod daemon_launch;

use tauri::Manager;

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let launch = daemon_launch::DaemonLaunch::discover(
                app.path().resource_dir()?,
                app.path().app_local_data_dir()?,
            );
            app.manage(daemon::Daemon::new(app.path().app_config_dir()?, launch)?);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            daemon::connection_info,
            daemon::connect,
            daemon::api_request,
            daemon::save_artifact,
            daemon::pick_runner_executable,
            daemon::stream_events,
            daemon::close_stream,
        ])
        .run(tauri::generate_context!())
        .expect("Could not start ENTRA desktop");
}
