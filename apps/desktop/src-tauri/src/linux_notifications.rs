// Without an application handler WebKitGTK denies notification requests.
fn can_prompt(uri: &str, active: bool) -> bool {
    active && uri.starts_with("tauri://localhost/")
}

fn remember_grant(path: &std::path::Path) -> std::io::Result<()> {
    use std::io::Write;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::File::create_new(path)?.write_all(b"allow")
}

#[test]
fn saves_only_explicit_consent_in_a_new_profile() {
    let dir = std::env::temp_dir().join(format!("entra-grant-{}", std::process::id()));
    std::fs::create_dir(&dir).unwrap();
    let grant = dir.join("config/notification-grant");
    assert!(!grant.exists());
    remember_grant(&grant).unwrap();
    assert_eq!(std::fs::read_to_string(&grant).unwrap(), "allow");
    assert!(remember_grant(&grant).is_err());
    std::fs::remove_file(grant).unwrap();
    std::fs::remove_dir(dir.join("config")).unwrap();
    std::fs::remove_dir(dir).unwrap();
}

#[cfg(target_os = "linux")]
pub fn install(view: &webkit2gtk::WebView, grant: std::path::PathBuf) {
    use gtk::{
        glib::{self, prelude::*},
        prelude::{DialogExt, DialogExtManual, GtkWindowExt, WidgetExt},
        ButtonsType, DialogFlags, MessageDialog, MessageType, ResponseType, Window,
    };
    use webkit2gtk::{
        NotificationExt, NotificationPermissionRequest, PermissionRequestExt, SecurityOrigin,
        WebContextExt, WebViewExt,
    };

    // A mode selected in the web UI is not a permission grant. Restore only an
    // explicit decision from the native prompt for this bundled origin.
    if let Some(context) = view.context() {
        let restore = grant.clone();
        let initialize = move |context: &webkit2gtk::WebContext| {
            if std::fs::read_to_string(&restore).as_deref().ok() == Some("allow") {
                let origin = SecurityOrigin::for_uri("tauri://localhost/");
                context.initialize_notification_permissions(&[&origin], &[]);
            }
        };
        initialize(&context);
        context.connect_initialize_notification_permissions(initialize);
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
            if response == ResponseType::Yes
                && view.upgrade().and_then(|v| v.uri()).as_ref() == Some(&uri)
            {
                let _ = remember_grant(&grant);
                request.allow();
            } else {
                let _ = std::fs::remove_file(grant);
                request.deny();
            }
        });
        true
    });

    // Keep WebKitGTK's native delivery and JS click dispatch. Present the
    // original GTK window even when the compositor ignores window.focus().
    view.connect_show_notification(|view, notification| {
        let view = view.downgrade();
        notification.connect_clicked(move |_| {
            if let Some(parent) = view
                .upgrade()
                .and_then(|v| v.toplevel())
                .and_then(|w| w.downcast::<Window>().ok())
            {
                parent.present();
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
