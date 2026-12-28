#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod daemon;
mod daemon_launch;
mod desktop_updates;
#[cfg(target_os = "linux")]
mod linux_launcher;
#[cfg(any(target_os = "linux", test))]
mod linux_notifications;
#[cfg(any(target_os = "linux", all(test, unix)))]
mod linux_paint;
#[cfg(all(target_os = "macos", feature = "native-ui-tests"))]
mod native_ui;
#[cfg(windows)]
mod windows_tray;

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
    #[cfg(target_os = "linux")]
    linux_paint::configure();
    #[cfg(windows)]
    let portable = {
        let exe = std::env::current_exe().expect("Cannot locate ENTRA");
        let root = exe.parent().unwrap();
        let browser = root.join("WebView2");
        if browser.join("msedgewebview2.exe").is_file() {
            std::env::set_var("WEBVIEW2_BROWSER_EXECUTABLE_FOLDER", browser);
        }
        root.join("portable.flag").is_file().then(|| {
            let data = root.join("data");
            std::env::set_var("ENTRA_PORTABLE", "1");
            std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", data.join("WebView2"));
            data
        })
    };
    let context = tauri::generate_context!();
    #[cfg(all(target_os = "macos", feature = "native-ui-tests"))]
    let context = native_ui::isolated_context(context);
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .register_asynchronous_uri_scheme_protocol("entra-media", |ctx, request, responder| {
            if ctx.webview_label() != "main" {
                responder.respond(
                    tauri::http::Response::builder()
                        .status(403)
                        .header("Content-Type", "text/plain; charset=utf-8")
                        .body(b"Main window required".to_vec())
                        .unwrap(),
                );
                return;
            }
            if request.uri().query().is_some() {
                responder.respond(
                    tauri::http::Response::builder()
                        .status(403)
                        .header("Content-Type", "text/plain; charset=utf-8")
                        .body(b"Query strings are not allowed".to_vec())
                        .unwrap(),
                );
                return;
            }
            let method = request.method().as_str().to_owned();
            let path = request.uri().path().to_owned();
            let range = request
                .headers()
                .get("range")
                .and_then(|value| value.to_str().ok())
                .map(str::to_owned);
            let app = ctx.app_handle().clone();
            tauri::async_runtime::spawn(async move {
                let response = app
                    .state::<daemon::Daemon>()
                    .media_proxy(&method, &path, range.as_deref())
                    .await;
                responder.respond(response);
            });
        })
        .setup(move |app| {
            #[cfg(windows)]
            windows_tray::install(app.handle())?;
            #[cfg(windows)]
            let (data, config) = {
                let root = portable.unwrap_or(app.path().local_data_dir()?.join("ENTRA"));
                (root.clone(), root)
            };
            #[cfg(unix)]
            let (data, config) = (
                app.path().app_local_data_dir()?,
                app.path().app_config_dir()?,
            );
            let launch = daemon_launch::DaemonLaunch::discover(app.path().resource_dir()?, data);
            app.manage(daemon::Daemon::new(config, launch)?);
            app.manage(desktop_updates::DesktopUpdates::default());
            app.manage(QuitRequest::default());
            #[cfg(target_os = "macos")]
            manage_macos_quit(app.handle())?;
            #[cfg(target_os = "linux")]
            if let Some(window) = app.get_webview_window("main") {
                linux_paint::watch(&window)?;
                let grant = app.path().app_config_dir()?.join("notification-grant");
                app.manage(NotificationGrant(grant.clone()));
                window.with_webview(move |platform| {
                    linux_notifications::install(&platform.inner(), grant);
                })?;
            }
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
                #[cfg(windows)]
                if windows_tray::available() && window.hide().is_ok() {
                    return;
                }
                quit_desktop(window.app_handle());
            }
        })
        .invoke_handler(desktop_commands())
        .build(context)
        .expect("Could not start ENTRA desktop");
    #[cfg(target_os = "linux")]
    if let Ok(dir) = app.path().app_config_dir() {
        linux_notifications::before_run(dir.join("notification-grant"));
    }
    app.run(|app, event| {
        if let RunEvent::ExitRequested {
            code: None, api, ..
        } = event
        {
            api.prevent_exit();
            quit_desktop(app);
        }
    });
}

#[cfg(any(target_os = "linux", test))]
struct NotificationGrant(std::path::PathBuf);

// WebKitGTK reports default for a saved denial until the first permission request.
#[tauri::command]
fn notification_denied<R: tauri::Runtime>(webview: tauri::Webview<R>) -> Result<bool, String> {
    if webview.label() != "main" {
        return Err("Main window required".into());
    }
    #[cfg(any(target_os = "linux", test))]
    if let Some(grant) = webview.try_state::<NotificationGrant>() {
        return Ok(linux_notifications::saved_permission(&grant.0) == Some(false));
    }
    Ok(false)
}

fn desktop_commands<R: tauri::Runtime>(
) -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
        daemon::notify_background,
        notification_denied,
        daemon::connection_info,
        daemon::connect,
        daemon::restart_daemon,
        daemon::api_request,
        daemon::save_artifact,
        daemon::read_clipboard_image,
        daemon::pick_runner_executable,
        daemon::stream_events,
        daemon::close_stream,
        daemon::open_file_with_system,
        daemon::reveal_file_in_manager,
        desktop_updates::desktop_update_check,
        desktop_updates::desktop_update_install,
    ]
}

#[cfg(test)]
#[path = "tests/ipc.rs"]
mod ipc_tests;

#[cfg(test)]
#[path = "tests/csp.rs"]
mod csp_tests;
