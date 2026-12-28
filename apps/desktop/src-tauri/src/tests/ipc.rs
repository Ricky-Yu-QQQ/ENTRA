use crate::{
    daemon::{
        test_http::{HttpReply, Loopback},
        Daemon,
    },
    desktop_commands,
    desktop_updates::DesktopUpdates,
};
use serde_json::{json, Value};
use tauri::{
    ipc::{CallbackFn, InvokeBody},
    test::{get_ipc_response, mock_builder, mock_context, noop_assets, INVOKE_KEY},
    webview::InvokeRequest,
    WebviewWindowBuilder,
};

#[tokio::test]
async fn desktop_webview_dispatches_workspace_and_update_commands_with_the_expected_wire_formats() {
    let fixture = Loopback::serve(|request| match request.path.as_str() {
        "/api/agents" => HttpReply::json(200, json!({"agents": []})),
        "/health" => HttpReply::json(200, json!({"version": "1.1.2-fixture"})),
        _ => HttpReply::raw(404, "missing"),
    })
    .await;
    let port = fixture.port;
    tokio::task::spawn_blocking(move || {
        let temp = tempfile::tempdir().unwrap();
        let initial = 62451;
        std::fs::write(
            temp.path().join("workspace.json"),
            json!({ "port": initial }).to_string(),
        )
        .unwrap();
        let daemon = Daemon::new(temp.path().into(), None).unwrap();
        let mut context = mock_context(noop_assets());
        context
            .config_mut()
            .plugins
            .0
            .insert("updater".to_owned(), json!({"endpoints": [], "pubkey": ""}));
        let app = mock_builder()
            .plugin(tauri_plugin_updater::Builder::new().build())
            .manage(crate::NotificationGrant(
                temp.path().join("notification-grant"),
            ))
            .manage(daemon)
            .manage(DesktopUpdates::default())
            .invoke_handler(desktop_commands())
            .build(context)
            .unwrap();
        let webview = WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let invoke_for = |webview: &tauri::WebviewWindow<tauri::test::MockRuntime>,
                          command: &str,
                          payload: Value| {
            get_ipc_response(
                webview,
                InvokeRequest {
                    cmd: command.into(),
                    callback: CallbackFn(0),
                    error: CallbackFn(1),
                    url: if cfg!(target_os = "windows") {
                        "http://tauri.localhost"
                    } else {
                        "tauri://localhost"
                    }
                    .parse()
                    .unwrap(),
                    body: InvokeBody::Json(payload),
                    headers: Default::default(),
                    invoke_key: INVOKE_KEY.to_owned(),
                },
            )
            .map(|reply| reply.deserialize::<Value>().unwrap())
        };
        let invoke = |command: &str, payload: Value| invoke_for(&webview, command, payload);
        assert_eq!(invoke("notification_denied", json!({})).unwrap(), false);
        let grant = temp.path().join("notification-grant");
        std::fs::write(&grant, "allow").unwrap();
        assert_eq!(invoke("notification_denied", json!({})).unwrap(), false);
        std::fs::write(&grant, "deny").unwrap();
        assert_eq!(invoke("notification_denied", json!({})).unwrap(), true);
        let other = WebviewWindowBuilder::new(&app, "other", Default::default())
            .build()
            .unwrap();
        assert_eq!(
            invoke_for(&other, "notification_denied", json!({})).unwrap_err(),
            "Main window required"
        );
        assert_eq!(
            invoke("connection_info", json!({})).unwrap(),
            json!([initial, false])
        );
        assert_eq!(
            invoke("restart_daemon", json!({})).unwrap_err(),
            "请先连接本地工作区"
        );
        assert_eq!(
            invoke("connect", json!({"port": port, "token": null})).unwrap(),
            json!({"version": "1.1.2-fixture", "canRestart": false, "restartError": null})
        );
        assert_eq!(
            invoke("connection_info", json!({})).unwrap(),
            json!([port, true])
        );
        assert_eq!(
            invoke(
                "api_request",
                json!({"method": "GET", "path": "/api/agents", "body": null})
            )
            .unwrap(),
            json!({"status": 200, "body": "{\"agents\":[]}"})
        );
        assert_eq!(
            invoke(
                "stream_events",
                json!({"id": 5, "cursor": {"lastSeq": 3}, "frames": "__CHANNEL__:2"})
            )
            .unwrap_err(),
            "事件流连接失败"
        );
        assert_eq!(
            invoke("close_stream", json!({"id": 5})).unwrap(),
            Value::Null
        );
        assert_eq!(
            invoke("save_artifact", json!({"id": "invalid", "name": "fixture"})).unwrap_err(),
            "附件编号无效"
        );
        assert_eq!(
            invoke_for(
                &other,
                "open_file_with_system",
                json!({"path": "/tmp/example.txt"})
            )
            .unwrap_err(),
            "Main window required"
        );
        assert_eq!(
            invoke_for(
                &other,
                "reveal_file_in_manager",
                json!({"path": "/tmp/example.txt"})
            )
            .unwrap_err(),
            "Main window required"
        );
        for bad in [
            "https://example.com/file.mp4",
            "relative/path.txt",
            "/tmp/bad\0path.txt",
            "/tmp/entra-definitely-absent-376-file.txt",
        ] {
            assert!(
                invoke("open_file_with_system", json!({"path": bad})).is_err(),
                "open_file_with_system should reject {bad:?}"
            );
            assert!(
                invoke("reveal_file_in_manager", json!({"path": bad})).is_err(),
                "reveal_file_in_manager should reject {bad:?}"
            );
        }
        #[cfg(not(target_os = "linux"))]
        assert_eq!(
            invoke("read_clipboard_image", json!({})).unwrap(),
            Value::Null
        );
        assert_eq!(
            invoke("notify_background", json!({"event": "run_finished"})).unwrap(),
            Value::Null
        );
        assert_eq!(
            invoke("notify_background", json!({"event": "arbitrary text"})).unwrap_err(),
            "Unsupported notification"
        );
        let update_error = invoke("desktop_update_check", json!({})).unwrap_err();
        assert!(update_error
            .as_str()
            .unwrap()
            .to_lowercase()
            .contains("endpoint"));
        assert_eq!(
            invoke(
                "desktop_update_install",
                json!({"version":"99.0.1", "progress":"__CHANNEL__:2"})
            )
            .unwrap_err(),
            "In-app installation requires a signed macOS app or Linux AppImage"
        );
    })
    .await
    .unwrap();
}
