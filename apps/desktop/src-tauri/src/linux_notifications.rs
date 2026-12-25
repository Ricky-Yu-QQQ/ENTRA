// Without an application handler WebKitGTK denies notification requests.
fn can_prompt(uri: &str, active: bool) -> bool {
    active && uri.starts_with("tauri://localhost/")
}

pub(crate) fn saved_permission(path: &std::path::Path) -> Option<bool> {
    match std::fs::read(path).ok()?.as_slice() {
        b"allow" => Some(true),
        b"deny" => Some(false),
        _ => None,
    }
}

fn remember_permission(path: &std::path::Path, allowed: bool) -> std::io::Result<()> {
    use std::io::Write;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::File::create_new(path)?.write_all(if allowed { b"allow" } else { b"deny" })
}

#[test]
fn saves_only_explicit_consent_in_a_new_profile() {
    let dir = std::env::temp_dir().join(format!("entra-grant-{}", std::process::id()));
    std::fs::create_dir(&dir).unwrap();
    let grant = dir.join("config/notification-grant");
    assert!(!grant.exists());
    remember_permission(&grant, true).unwrap();
    assert_eq!(std::fs::read_to_string(&grant).unwrap(), "allow");
    assert!(remember_permission(&grant, true).is_err());
    std::fs::remove_file(grant).unwrap();
    std::fs::remove_dir(dir.join("config")).unwrap();
    std::fs::remove_dir(dir).unwrap();
}

#[cfg(target_os = "linux")]
fn initialize(context: &webkit2gtk::WebContext, allowed: bool) {
    use webkit2gtk::{SecurityOrigin, WebContextExt};
    let origin = SecurityOrigin::for_uri("tauri://localhost/");
    if allowed {
        context.initialize_notification_permissions(&[&origin], &[]);
    } else {
        context.initialize_notification_permissions(&[], &[&origin]);
    }
}

// Tauri builds the configured main window before setup. By the time we get
// its WebView, WebKit has already copied permissions into the first process.
// Wry owns the context, so observe its first initialization before app.run.
#[cfg(target_os = "linux")]
pub fn before_run(grant: std::path::PathBuf) {
    use gtk::glib::{self, gobject_ffi as ffi, prelude::*, translate::IntoGlib};
    use webkit2gtk::WebContext;
    let Some(allowed) = saved_permission(&grant) else {
        return;
    };
    unsafe extern "C" fn restore<const ALLOWED: bool>(
        _: *mut ffi::GSignalInvocationHint,
        count: u32,
        values: *const ffi::GValue,
        _: glib::ffi::gpointer,
    ) -> glib::ffi::gboolean {
        // GObject borrows the instance as the first GValue for this callback.
        // glib::Value is transparent over GValue. No pointers escape the hook.
        if count != 0 && !values.is_null() {
            let instance = unsafe { &*values.cast::<glib::Value>() };
            if let Ok(context) = instance.get::<WebContext>() {
                initialize(&context, ALLOWED);
            }
        }
        glib::ffi::GFALSE // Remove this hook after the first launch.
    }
    let ty = WebContext::static_type();
    let Some(_class) = glib::Class::<WebContext>::from_type(ty) else {
        return;
    };
    let Some(signal) = glib::subclass::SignalId::lookup("initialize-notification-permissions", ty)
    else {
        return;
    };
    // No object or application data is retained by the process-wide hook.
    unsafe {
        ffi::g_signal_add_emission_hook(
            signal.into_glib(),
            0,
            Some(if allowed {
                restore::<true>
            } else {
                restore::<false>
            }),
            std::ptr::null_mut(),
            None,
        );
    }
}

#[cfg(target_os = "linux")]
pub fn install(view: &webkit2gtk::WebView, grant: std::path::PathBuf) {
    use gtk::{
        glib::{self, prelude::*},
        prelude::{DialogExt, DialogExtManual, GtkWindowExt, WidgetExt},
        ButtonsType, DialogFlags, MessageDialog, MessageType, ResponseType, Window,
    };
    use webkit2gtk::{
        NotificationExt, NotificationPermissionRequest, PermissionRequestExt, WebContextExt,
        WebViewExt,
    };

    // A mode selected in the web UI is not a permission grant. Restore only an
    // explicit decision from the native prompt for this bundled origin.
    if let Some(context) = view.context() {
        let restore = grant.clone();
        context.connect_initialize_notification_permissions(move |context| {
            if let Some(allowed) = saved_permission(&restore) {
                initialize(context, allowed);
            }
        });
    }
    view.connect_permission_request(move |view, request| {
        if !request.is::<NotificationPermissionRequest>() {
            return false;
        }
        let Some(parent) = view.toplevel().and_then(|w| w.downcast::<Window>().ok()) else {
            request.deny();
            return true;
        };
        let uri = view.uri().unwrap_or_default();
        if !can_prompt(&uri, parent.is_active()) {
            request.deny();
            return true;
        }
        if let Some(allowed) = saved_permission(&grant) {
            if allowed {
                request.allow();
            } else {
                request.deny();
            }
            return true;
        }
        let dialog = MessageDialog::new(
            Some(&parent),
            DialogFlags::MODAL | DialogFlags::DESTROY_WITH_PARENT,
            MessageType::Question,
            ButtonsType::None,
            "允许 ENTRA 发送系统通知吗？通知不会显示消息正文。可在设置中选择安静模式关闭提醒。",
        );
        dialog.add_button("拒绝", ResponseType::No);
        dialog.add_button("允许", ResponseType::Yes);
        dialog.set_default_response(ResponseType::No);
        let request = request.clone();
        let view = view.downgrade();
        let grant = grant.clone();
        glib::MainContext::default().spawn_local(async move {
            let response = dialog.run_future().await;
            dialog.close();
            let same_page = view.upgrade().and_then(|v| v.uri()).as_ref() == Some(&uri);
            if same_page && response == ResponseType::Yes {
                if remember_permission(&grant, true).is_err()
                    && saved_permission(&grant) == Some(false)
                {
                    request.deny();
                    return;
                }
                request.allow();
            } else {
                if same_page && response == ResponseType::No {
                    let _ = remember_permission(&grant, false);
                }
                request.deny();
            }
        });
        true
    });

    // Keep WebKitGTK's native delivery and JS click dispatch. Present the
    // original GTK window even when the compositor ignores window.focus().
    view.connect_show_notification(|view, notification| {
        let view = view.downgrade();
        let trace = std::env::var("ENTRA_NOTIFICATION_TRACE").as_deref() == Ok("1");
        if trace {
            // This transient WebKit ID is not the notification daemon's ID.
            let id = notification.id();
            let tagged = notification.tag().is_some_and(|tag| !tag.is_empty());
            eprintln!("ENTRA notification: GTK show webkit={id} tagged={tagged}");
            notification.connect_closed(move |_| {
                eprintln!("ENTRA notification: GTK closed webkit={id}");
            });
        }
        notification.connect_clicked(move |notification| {
            if trace {
                eprintln!("ENTRA notification: GTK clicked webkit={}", notification.id());
            }
            if let Some(parent) = view
                .upgrade()
                .and_then(|v| v.toplevel())
                .and_then(|w| w.downcast::<Window>().ok())
            {
                parent.deiconify();
                if let Some(window) = parent
                    .window()
                    .and_then(|w| w.downcast::<gdkx11::X11Window>().ok())
                {
                    // A D-Bus action has no current GTK event. A stale user time
                    // makes Mutter set DEMANDS_ATTENTION instead of activating.
                    let gdk_window = window.upcast_ref::<gtk::gdk::Window>();
                    let mask = gdk_window.events();
                    gdk_window.set_events(mask | gtk::gdk::EventMask::PROPERTY_CHANGE_MASK);
                    let time = gdkx11::x11_get_server_time(&window);
                    gdk_window.set_events(mask);
                    parent.present_with_time(time);
                } else {
                    parent.present();
                }
            }
        });
        false
    });
}

#[test]
fn only_the_active_bundled_app_can_prompt() {
    assert!(can_prompt("tauri://localhost/index.html#chat/1", true));
    assert!(can_prompt("tauri://localhost/#channels/2", true));
    assert!(!can_prompt("tauri://localhost/", false));
    assert!(!can_prompt("tauri://localhost.evil/", true));
    assert!(!can_prompt("tauri://localhost@other/", true));
    assert!(!can_prompt("https://localhost/", true));
}

#[test]
fn restores_before_tauri_creates_the_first_web_process() {
    let main = include_str!("main.rs");
    let startup = main.split(".run(|app, event|").next().unwrap();
    assert!(startup.contains("linux_notifications::before_run("));
}

#[test]
fn x11_activation_uses_a_fresh_timestamp_only_on_click() {
    let source = include_str!("linux_notifications.rs")
        .split("#[test]\nfn restores_before")
        .next()
        .unwrap();
    let (before, click) = source.split_once("notification.connect_clicked").unwrap();
    assert!(!before.contains("present_with_time"));
    assert!(click.contains("x11_get_server_time"));
    assert!(click.contains("present_with_time"));
}

#[test]
fn explicit_denial_survives_restart_and_cannot_be_overwritten_by_allow() {
    let dir = std::env::temp_dir().join(format!("entra-denied-{}", std::process::id()));
    std::fs::create_dir(&dir).unwrap();
    let grant = dir.join("notification-grant");
    // An explicit refusal must not turn into an undecided profile on restart.
    remember_permission(&grant, false).unwrap();
    assert_eq!(saved_permission(&grant), Some(false));
    assert!(remember_permission(&grant, true).is_err());
    assert_eq!(saved_permission(&grant), Some(false));
    std::fs::remove_file(grant).unwrap();
    std::fs::remove_dir(dir).unwrap();
}
