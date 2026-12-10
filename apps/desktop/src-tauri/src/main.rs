#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod daemon;
mod daemon_launch;
mod desktop_updates;
#[cfg(target_os = "linux")]
mod linux_launcher;
#[cfg(all(target_os = "macos", feature = "native-ui-tests"))]
mod native_ui;

use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Manager, RunEvent, WindowEvent};
use tauri_plugin_dialog::DialogExt;

#[derive(Default)]
struct QuitRequest(AtomicBool);

#[cfg(target_os = "macos")]
fn manage_macos_quit(app: &AppHandle) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem, MenuItemKind};
    const QUIT: &str = "quit-entra";
    let menu = Menu::default(app)?;
    if let Some(MenuItemKind::Submenu(application)) = menu.items()?.first() {
        // The default Mac application menu ends in the Cocoa Quit item, which exits
        // directly. Route the same label and shortcut through the desktop shutdown.
        if let Some(MenuItemKind::Predefined(quit)) = application.items()?.last() {
            let replacement = MenuItem::with_id(app, QUIT, quit.text()?, true, Some("Cmd+Q"))?;
            application.remove(quit)?;
            application.append(&replacement)?;
            app.set_menu(menu)?;
            app.on_menu_event(|app, event| {
                if event.id().as_ref() == QUIT {
                    quit_desktop(app);
                }
            });
        }
    }
    Ok(())
}

fn quit_desktop(app: &AppHandle) {
    if app.state::<QuitRequest>().0.swap(true, Ordering::AcqRel) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let result = app.state::<daemon::Daemon>().prepare_exit().await;
        if let Err(error) = result {
            #[cfg(all(target_os = "macos", feature = "native-ui-tests"))]
            eprintln!("Native test quit refused: {error}");
            let message = if error == daemon_launch::DAEMON_BUSY {
                "本机仍有任务或对话在运行。请完成或取消后再退出 ENTRA。".into()
            } else {
                error
            };
            let handle = app.clone();
            let mut dialog = app.dialog().message(message).title("退出 ENTRA");
            if let Some(window) = app.get_webview_window("main") {
                dialog = dialog.parent(&window);
            }
            dialog.show(move |_| {
                handle
                    .state::<QuitRequest>()
                    .0
                    .store(false, Ordering::Release);
            });
        } else {
            app.exit(0);
        }
    });
}

fn main() {
    let context = tauri::generate_context!();
    #[cfg(all(target_os = "macos", feature = "native-ui-tests"))]
    let context = native_ui::isolated_context(context);
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            let launch = daemon_launch::DaemonLaunch::discover(
                app.path().resource_dir()?,
                app.path().app_local_data_dir()?,
            );
            app.manage(daemon::Daemon::new(app.path().app_config_dir()?, launch)?);
            app.manage(desktop_updates::DesktopUpdates::default());
            app.manage(QuitRequest::default());
            #[cfg(target_os = "macos")]
            manage_macos_quit(app.handle())?;
            #[cfg(target_os = "linux")]
            if let Err(error) = linux_launcher::refresh(app.handle()) {
                eprintln!("Could not refresh the ENTRA launcher icon: {error}");
            }
            #[cfg(all(target_os = "macos", feature = "native-ui-tests"))]
            native_ui::start(app.handle().clone());
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                quit_desktop(window.app_handle());
            }
        })
        .invoke_handler(desktop_commands())
        .build(context)
        .expect("Could not start ENTRA desktop")
        .run(|app, event| {
            if let RunEvent::ExitRequested {
                code: None, api, ..
            } = event
            {
                api.prevent_exit();
                quit_desktop(app);
            }
        });
}

fn desktop_commands<R: tauri::Runtime>(
) -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
        daemon::connection_info,
        daemon::connect,
        daemon::restart_daemon,
        daemon::api_request,
        daemon::save_artifact,
        daemon::read_clipboard_image,
        daemon::pick_runner_executable,
        daemon::stream_events,
        daemon::close_stream,
        desktop_updates::desktop_update_check,
        desktop_updates::desktop_update_install,
    ]
}

#[cfg(test)]
#[path = "tests/ipc.rs"]
mod ipc_tests;
