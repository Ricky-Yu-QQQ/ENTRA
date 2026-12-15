use super::*;
use crate::daemon::test_http::{HttpReply, Loopback};
use serde_json::{json, Value};
use tauri::{
    ipc::InvokeResponseBody,
    test::{mock_builder, mock_context, noop_assets, MockRuntime},
};
use tauri_plugin_updater::{ReleaseManifestPlatform, RemoteReleaseInner};
use tokio::sync::mpsc;

fn config(updater: Value) -> Config {
    serde_json::from_value(
        json!({"identifier": "dev.entra.desktop.fixture", "plugins": {"updater": updater}}),
    )
    .unwrap()
}

fn fixture_app(config: Config) -> tauri::App<MockRuntime> {
    let mut context = mock_context(noop_assets());
    *context.config_mut() = config;
    mock_builder()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .build(context)
        .unwrap()
}

fn progress() -> (
    Channel<DesktopUpdateProgress>,
    mpsc::UnboundedReceiver<Value>,
) {
    let (sender, receiver) = mpsc::unbounded_channel();
    let channel = Channel::new(move |body| {
        let InvokeResponseBody::Json(body) = body else {
            panic!("update progress must be JSON");
        };
        sender.send(serde_json::from_str(&body).unwrap()).unwrap();
        Ok(())
    });
    (channel, receiver)
}

#[test]
fn requires_an_installable_package_and_nonempty_signing_key() {
    assert!(!allows_install(&Config::default(), false, || panic!(
        "missing updater config"
    )));
    for invalid in [json!({}), json!({"pubkey": 12}), json!({"pubkey": "  "})] {
        assert!(!allows_install(&config(invalid), false, || panic!(
            "missing pubkey"
        )));
    }
    let signed = config(json!({"pubkey": "signing-key-fixture"}));
    assert!(!allows_install(&signed, true, || panic!(
        "development build"
    )));
    assert!(!allows_install(&signed, false, || false));
    assert!(allows_install(&signed, false, || true));
}

#[cfg(target_os = "macos")]
#[test]
fn requires_the_correct_macos_bundle_structure() {
    assert!(macos_bundle(Path::new(
        "/Applications/ENTRA.app/Contents/MacOS/entra-desktop"
    )));
    for invalid in [
        "entra-desktop",
        "/tmp/ENTRA.app/Contents/Resources/entra-desktop",
        "/tmp/ENTRA.app/Wrong/MacOS/entra-desktop",
        "/tmp/ENTRA/Contents/MacOS/entra-desktop",
    ] {
        assert!(!macos_bundle(Path::new(invalid)), "{invalid}");
    }
}

#[test]
fn only_offers_stable_versions_newer_than_the_running_version() {
    for (version, expected) in [
        ("2.0.0-alpha.1", false),
        ("1.1.1", false),
        ("1.1.2", false),
        ("1.1.3", true),
    ] {
        let remote = RemoteRelease {
            version: version.parse().unwrap(),
            notes: None,
            pub_date: None,
            data: RemoteReleaseInner::Dynamic(ReleaseManifestPlatform {
                url: "https://example.invalid/app.tgz".parse().unwrap(),
                signature: "fixture-signature".into(),
            }),
        };
        assert_eq!(
            stable_upgrade(Version::new(1, 1, 2), remote),
            expected,
            "{version}"
        );
    }
}

#[tokio::test]
async fn records_the_release_outcome_and_checks_the_exact_selected_version() {
    let missing = fixture_app(config(
        json!({"endpoints": [], "pubkey":"fixture-signature"}),
    ));
    assert!(matches!(
        updater(missing.handle()),
        Err(Error::EmptyEndpoints)
    ));
    let app = fixture_app(config(
        json!({"endpoints": ["https://example.invalid/latest"], "pubkey":"fixture-signature"}),
    ));
    let client = updater(app.handle()).unwrap();
    let update = client.restore_update(json!({
        "version": "99.0.1", "url": "https://example.invalid/app.tgz", "signature": "fixture-signature"
    })).unwrap().unwrap();
    let mut selected = None;
    let available = record_check(&mut selected, Ok(Some(update.clone())), || true).unwrap();
    assert_eq!(
        serde_json::to_value(available).unwrap(),
        json!({"status":"available", "version":"99.0.1", "canInstall":true})
    );
    assert_eq!(
        selected_update(selected.as_ref(), "99.0.1")
            .unwrap()
            .version,
        "99.0.1"
    );
    assert!(selected_update(selected.as_ref(), "99.0.0").is_err());
    assert!(record_check(&mut selected, Err(Error::EmptyEndpoints), || panic!()).is_err());
    assert!(selected.is_some());
    let current = record_check(&mut selected, Ok(None), || panic!()).unwrap();
    assert_eq!(
        serde_json::to_value(current).unwrap(),
        json!({"status":"current"})
    );
    assert!(selected_update(selected.as_ref(), "99.0.1").is_err());
    selected = Some(update);
    let unavailable =
        record_check(&mut selected, Err(Error::ReleaseNotFound), || panic!()).unwrap();
    assert_eq!(
        serde_json::to_value(unavailable).unwrap(),
        json!({"status":"releaseUnavailable"})
    );
    assert!(selected.is_none());
}

#[tokio::test]
async fn emits_download_then_verification_and_rejects_an_invalid_signature() {
    let server = Loopback::serve(|request| {
        assert_eq!(request.path, "/archive");
        HttpReply::raw(200, "unsigned replacement")
    })
    .await;
    let app = fixture_app(config(
        json!({"endpoints": ["https://example.invalid/latest"], "pubkey":"fixture-signature"}),
    ));
    let client = app.updater_builder().no_proxy().build().unwrap();
    let update = client.restore_update(json!({
        "version": "99.0.1", "url": format!("http://127.0.0.1:{}/archive", server.port), "signature": "incorrect"
    })).unwrap().unwrap();
    let (channel, mut receiver) = progress();
    let updates = DesktopUpdates::default();
    let temp = tempfile::tempdir().unwrap();
    let daemon = Daemon::new(temp.path().into(), None).unwrap();
    let guard = updates.0.lock().await;
    let attempt = || {
        updates.install(&daemon, "99.0.1", &channel, || {
            panic!("invalid package should not restart")
        })
    };
    let busy = updates.0.try_lock().err().unwrap().to_string();
    assert_eq!(attempt().await.unwrap_err(), busy);
    drop(guard);
    assert_eq!(
        attempt().await.unwrap_err(),
        "Check for updates again before installing"
    );
    *updates.0.lock().await = Some(update);
    assert_eq!(
        attempt().await.unwrap_err(),
        "Update signature verification failed"
    );
    daemon.prepare_exit().await.unwrap();
    assert_eq!(
        receiver.try_recv().unwrap(),
        json!({"phase":"downloading", "percent": null})
    );
    assert_eq!(
        receiver.try_recv().unwrap(),
        json!({"phase":"downloading", "percent": 100})
    );
    assert_eq!(receiver.try_recv().unwrap(), json!({"phase":"verifying"}));
    assert!(receiver.try_recv().is_err());
}

#[test]
fn reports_only_changed_percentages_and_handles_unknown_sizes() {
    let (channel, mut events) = progress();
    let mut received = 0;
    let mut percent = None;
    for (chunk, length) in [
        (1, None),
        (2, Some(0)),
        (2, Some(100)),
        (0, Some(100)),
        (100, Some(100)),
        (0, None),
    ] {
        report_download(&channel, &mut received, &mut percent, chunk, length);
    }
    assert_eq!(
        events.try_recv().unwrap(),
        json!({"phase":"downloading", "percent":5})
    );
    assert_eq!(
        events.try_recv().unwrap(),
        json!({"phase":"downloading", "percent":100})
    );
    assert_eq!(
        events.try_recv().unwrap(),
        json!({"phase":"downloading", "percent":null})
    );
    assert!(events.try_recv().is_err());
}

#[tokio::test]
async fn updates_restart_only_after_success_and_preserve_the_original_install_error() {
    let temp = tempfile::tempdir().unwrap();
    let daemon = Daemon::new(temp.path().to_owned(), None).unwrap();
    let (channel, mut events) = progress();
    let failed = finish_install(
        &daemon,
        &channel,
        || Err("fixture installer rejected the package".into()),
        || panic!("restart after failure"),
    )
    .await;
    assert_eq!(
        failed.err().as_deref(),
        Some("fixture installer rejected the package")
    );
    assert_eq!(events.try_recv().unwrap(), json!({"phase":"installing"}));
    let mut restarted = false;
    finish_install(&daemon, &channel, || Ok(()), || restarted = true)
        .await
        .unwrap();
    assert!(restarted);
    assert_eq!(events.try_recv().unwrap(), json!({"phase":"installing"}));
    let blocked = finish_install(
        &daemon,
        &channel,
        || panic!("should not install"),
        || panic!("should not restart"),
    )
    .await;
    assert_eq!(blocked.err().as_deref(), Some("ENTRA 正在退出或更新"));
}

#[cfg(unix)]
#[tokio::test]
async fn update_reports_a_failed_daemon_recovery_with_the_original_error() {
    use crate::{daemon::tests::connected_bundled, daemon_launch::mock_daemon::Fixture};
    let temp = tempfile::tempdir().unwrap();
    let fixture = Fixture::new(temp.path());
    let daemon = connected_bundled(&fixture, &temp.path().join("app-config")).await;
    fixture.configure(json!({"crash": true}));
    let (channel, mut events) = progress();
    let result = finish_install(
        &daemon,
        &channel,
        || Err("installer failed".into()),
        || panic!("should not restart"),
    )
    .await;
    let message = result.err().unwrap();
    assert!(
        message.starts_with("installer failed\n守护进程恢复失败：守护进程启动失败"),
        "{message}"
    );
    assert_eq!(events.try_recv().unwrap(), json!({"phase":"installing"}));
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn signed_but_malformed_archive_preserves_the_app_and_recovers_the_daemon() {
    use crate::{daemon::tests::connected_bundled, daemon_launch::mock_daemon::Fixture};
    use base64::{engine::general_purpose::STANDARD, Engine};

    // Tauri updater's public test vector for the bytes `test`, signed for v2.0.0.
    const PUBLIC_KEY: &str = concat!(
        "untrusted comment: minisign public key: A49EF4746FA6E6D7\n",
        "RWTX5qZvdPSepDGWg2bz8n6ArQnBMwgQK1geVosorcbLzcunD+KJ+cYe",
    );
    const SIGNATURE: &str = concat!(
        "untrusted comment: signature from tauri secret key\n",
        "RUTX5qZvdPSepPF2zsjvP/L/TQtBLRnWRvaq+4omK1UEugtQp/USrGiI1v762sDy3id3aor7bRC9ETyeot6lMHHrWoZ5hjUM1Qc=\n",
        "trusted comment: timestamp:1791649051\tfile:payload\tversion:2.0.0\n",
        "DDq2CLOEl5cQmC2eJRHlnZPVViOZsu1CjpPKQoei4A/XBfkDqGO0B+QMrcrHgEQ5qV3mne75tdFWhJpqUXh9AA==",
    );
    let temp = tempfile::tempdir().unwrap();
    let executable = temp.path().join("Fixture.app/Contents/MacOS/entra-desktop");
    std::fs::create_dir_all(executable.parent().unwrap()).unwrap();
    std::fs::write(&executable, "installed fixture").unwrap();
    let app = fixture_app(config(json!({
        "endpoints": ["https://example.invalid/latest"],
        "pubkey": STANDARD.encode(PUBLIC_KEY),
        "requireSignedVersion": true,
    })));
    // The first redirected transfer drops before the response. Retry from the original URL.
    let dropped = std::cell::Cell::new(false);
    let server = Loopback::serve(move |request| {
        if request.path == "/archive" {
            let mut redirect = HttpReply::raw(302, "");
            redirect.extra_headers = "Location: /signed?token=fixture\r\n";
            return redirect;
        }
        assert_eq!(request.path, "/signed?token=fixture");
        if !dropped.replace(true) {
            return HttpReply::raw(0, "");
        }
        HttpReply::raw(200, "test")
    })
    .await;
    let update = app
        .updater_builder()
        .no_proxy()
        .executable_path(&executable)
        .build()
        .unwrap()
        .restore_update(json!({
            "version": "2.0.0", "url": format!("http://127.0.0.1:{}/archive", server.port),
            "signature": STANDARD.encode(SIGNATURE),
        }))
        .unwrap()
        .unwrap();
    let fixture = Fixture::new(temp.path());
    let daemon = connected_bundled(&fixture, &temp.path().join("app-config")).await;
    let updates = DesktopUpdates::default();
    *updates.0.lock().await = Some(update);
    let (channel, mut events) = progress();
    let result = updates
        .install(&daemon, "2.0.0", &channel, || {
            panic!("invalid archive should not restart")
        })
        .await;
    assert!(result.is_err());
    let phases: Vec<_> = std::iter::from_fn(|| events.try_recv().ok())
        .map(|event| event["phase"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(
        phases,
        [
            "downloading",
            "downloading",
            "downloading",
            "verifying",
            "installing"
        ]
    );
    assert_eq!(
        std::fs::read_to_string(executable).unwrap(),
        "installed fixture"
    );
    assert!(fixture.workspace.join(".daemon.lock").exists());
    daemon.prepare_exit().await.unwrap();
}

#[test]
fn only_retries_transient_download_statuses_and_redacts_details() {
    for (code, retry) in [(403, false), (429, false), (503, true), (408, true)] {
        let message =
            format!("Download request failed with status: {code} https://example.invalid/?secret");
        assert_eq!(
            download_failure(Error::Network(message)),
            (
                retry,
                format!("Download request failed with status: {code}")
            )
        );
    }
}

#[tokio::test]
async fn retries_a_dropped_connection_and_busy_server_but_never_installs_corrupt_bytes() {
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let server = Loopback::serve(move |_| match counter.fetch_add(1, Ordering::Relaxed) {
        0 => HttpReply::raw(0, ""),
        1 => HttpReply::raw(503, ""),
        _ => HttpReply::raw(200, "not signed"),
    })
    .await;
    let app = fixture_app(config(
        json!({"endpoints":["https://example.invalid/latest"],"pubkey":"fixture-signature"}),
    ));
    let update = app.updater_builder().no_proxy().build().unwrap().restore_update(json!({
        "version": "99.0.1", "url": format!("http://127.0.0.1:{}/archive?token=secret", server.port), "signature": "incorrect"
    })).unwrap().unwrap();
    let (channel, _receiver) = progress();
    assert_eq!(
        download_update(&update, &channel).await.unwrap_err(),
        "Update signature verification failed"
    );
    assert_eq!(calls.load(Ordering::Relaxed), 3);
}

#[tokio::test]
async fn slow_reads_exhaust_the_retry_budget_and_leave_manual_retry_available() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let app = fixture_app(config(
        json!({"endpoints":["https://example.invalid/latest"],"pubkey":"fixture-signature"}),
    ));
    let update = app.updater_builder().no_proxy()
        .configure_client(|client| client.read_timeout(Duration::from_millis(100)))
        .build().unwrap().restore_update(json!({
            "version": "99.0.1", "url": format!("http://{}/archive?token=secret", listener.local_addr().unwrap()), "signature": "incorrect"
        })).unwrap().unwrap();
    let (channel, mut receiver) = progress();
    assert_eq!(
        download_update(&update, &channel).await.unwrap_err(),
        "Download timed out"
    );
    let attempts = std::iter::from_fn(|| receiver.try_recv().ok()).count();
    assert_eq!(attempts, 3);
    assert!(selected_update(Some(&update), "99.0.1").is_ok());
}
