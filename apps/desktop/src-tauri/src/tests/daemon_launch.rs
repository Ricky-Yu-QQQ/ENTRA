use super::*;

#[test]
fn removes_unused_versions_after_daemon_exits() -> io::Result<()> {
    let temp = tempfile::tempdir()?;
    let resources = temp.path().join("resources");
    let cache = temp.path().join("cache");
    fs::create_dir(&resources)?;
    let first_version = "a".repeat(64);
    let second_version = "b".repeat(64);
    let legacy_version = "c".repeat(64);
    fs::create_dir_all(cache.join(&legacy_version))?;
    fs::create_dir(cache.join(".staging"))?;
    fs::write(resources.join("build-id"), &first_version)?;
    fs::create_dir_all(resources.join("web/assets"))?;
    fs::write(resources.join("web/assets/fixture.js"), "test bundle")?;

    let (first, lease) = install_runtime(&resources, &cache)?;
    assert!(!cache.join(".staging").exists());
    assert_eq!(
        fs::read_to_string(first.join("web/assets/fixture.js"))?,
        "test bundle"
    );
    let mut daemon = Command::new("/bin/sleep").arg("30").stdin(lease).spawn()?;
    let while_running = (|| {
        fs::write(resources.join("build-id"), &second_version)?;
        install_runtime(&resources, &cache)?;
        Ok::<_, io::Error>(first.is_dir())
    })();
    daemon.kill()?;
    daemon.wait()?;
    assert!(while_running?);

    // Another spawning test can inherit the descriptor until its child reaches exec.
    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    loop {
        let (current, _) = install_runtime(&resources, &cache)?;
        assert!(current.is_dir());
        if !first.exists() {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "finished daemon still holds its runtime lease"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(cache.join(legacy_version).is_dir());
    Ok(())
}

use super::mock_daemon::Fixture;
use serde_json::json;
use std::os::unix::fs::symlink;

async fn available_port() -> (u16, tokio::net::TcpListener) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    (listener.local_addr().unwrap().port(), listener)
}

fn reserve_loopback_port() -> (u16, tokio::net::TcpSocket) {
    let socket = tokio::net::TcpSocket::new_v4().unwrap();
    socket.bind("127.0.0.1:0".parse().unwrap()).unwrap();
    (socket.local_addr().unwrap().port(), socket)
}

fn marker_name(pid: impl std::fmt::Display) -> String {
    format!("{pid}-00000000-0000-0000-0000-000000000001.pid")
}

#[tokio::test]
async fn bundled_daemon_start_reports_cache_log_executable_and_port_failures() {
    let temp = tempfile::tempdir().unwrap();
    let fixture = Fixture::new(temp.path());
    let launch = fixture.launch();
    let client = Client::builder().no_proxy().build().unwrap();
    // Keep the port bound while it rejects connections. Releasing it would allow another
    // fixture to answer the readiness probe before this daemon's exit is observed.
    let (port, reservation) = reserve_loopback_port();
    let not_a_dir = temp.path().join("not-a-directory");
    fs::write(&not_a_dir, "fixture").unwrap();
    let result = launch.start(&client, port, &not_a_dir).await;
    assert!(result.err().unwrap().starts_with("无法创建工作区目录"));
    let log = fixture.workspace.join("daemon.log");
    fs::create_dir(&log).unwrap();
    let result = launch.start(&client, port, &fixture.workspace).await;
    assert!(result.err().unwrap().starts_with("无法写入守护进程日志"));
    fs::remove_dir(&log).unwrap();
    let build_id = fixture.resources.join("build-id");
    let original_id = fs::read_to_string(&build_id).unwrap();
    fs::write(&build_id, "invalid build").unwrap();
    let result = launch.start(&client, port, &fixture.workspace).await;
    assert!(result.err().unwrap().starts_with("无法准备 ENTRA 守护进程"));
    fs::write(&build_id, original_id).unwrap();
    let node = fixture.resources.join("node");
    fs::remove_file(&node).unwrap();
    let result = launch.start(&client, port, &fixture.workspace).await;
    assert!(result.err().unwrap().starts_with("无法启动 ENTRA 守护进程"));
    fs::remove_dir_all(fixture.app_data.join("daemon-runtime")).unwrap();
    fs::write(&node, "#!/bin/sh\nexit 17\n").unwrap();
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(&node, fs::Permissions::from_mode(0o700)).unwrap();
    let crash = launch
        .start(&client, port, &fixture.workspace)
        .await
        .err()
        .unwrap();
    assert!(
        crash.starts_with("守护进程启动失败"),
        "unexpected crash result: {crash}"
    );
    let occupied = reservation.listen(1).unwrap();
    let other = tokio::spawn(async move {
        let (mut connection, _) = occupied.accept().await.unwrap();
        let mut request = vec![0; 1024];
        let _ = connection.read(&mut request).await.unwrap();
        connection
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
            .await
            .unwrap();
    });
    let result = launch.start(&client, port, &fixture.workspace).await;
    assert_eq!(result.err().as_deref(), Some("端口已由另一个进程占用"));
    other.await.unwrap();
}

#[tokio::test]
async fn discovers_only_matching_legacy_process_and_lock_marker() {
    let temp = tempfile::tempdir().unwrap();
    let fixture = Fixture::new(temp.path());
    let launch = fixture.launch();
    let lock = fixture.workspace.join(".daemon.lock");
    assert!(launch.legacy_daemon(&fixture.workspace).is_none());
    fs::write(&lock, "ordinary file").unwrap();
    assert!(launch.legacy_daemon(&fixture.workspace).is_none());
    fs::remove_file(&lock).unwrap();
    let fake_lock = temp.path().join("elsewhere");
    fs::create_dir(&fake_lock).unwrap();
    symlink(&fake_lock, &lock).unwrap();
    assert!(launch.legacy_daemon(&fixture.workspace).is_none());
    fs::remove_file(&lock).unwrap();
    fs::create_dir(&lock).unwrap();
    assert!(launch.legacy_daemon(&fixture.workspace).is_none());
    for name in [
        "bad",
        "bad.pid",
        "bad-invalid.pid",
        "1-invalid.pid",
        "not-pid-00000000-0000-0000-0000-000000000001.pid",
    ] {
        let file = lock.join(name);
        fs::write(&file, "").unwrap();
        assert!(launch.legacy_daemon(&fixture.workspace).is_none());
        fs::remove_file(file).unwrap();
    }
    let one = lock.join(marker_name(1));
    fs::write(&one, "").unwrap();
    assert!(launch.legacy_daemon(&fixture.workspace).is_none());
    let missing = lock.join(marker_name(i32::MAX));
    fs::write(&missing, "").unwrap();
    assert!(launch.legacy_daemon(&fixture.workspace).is_none());
    fs::remove_file(&one).unwrap();
    assert!(launch.legacy_daemon(&fixture.workspace).is_none());
    fs::remove_file(&missing).unwrap();
    fs::create_dir(&one).unwrap();
    assert!(launch.legacy_daemon(&fixture.workspace).is_none());
    fs::remove_dir(&one).unwrap();
    let current = lock.join(marker_name(std::process::id()));
    fs::write(&current, "").unwrap();
    assert!(launch.legacy_daemon(&fixture.workspace).is_none());
    fs::remove_dir_all(&lock).unwrap();
    let (port, reserved) = available_port().await;
    drop(reserved);
    let child = fixture.start_legacy(port).await;
    let owner = launch.legacy_daemon(&fixture.workspace).unwrap();
    assert_eq!(owner.pid as u32, child.0.id());
    let prior_owner = LegacyDaemon {
        pid: owner.pid + 1,
        direct_bundle: false,
        marker: owner.marker.clone(),
    };
    assert_eq!(
        launch
            .stop_legacy(&fixture.workspace, &prior_owner)
            .await
            .err()
            .as_deref(),
        Some("守护进程已经变化，请重试")
    );
    launch
        .stop_legacy(&fixture.workspace, &owner)
        .await
        .unwrap();
    assert!(!owner.marker.exists());
}

#[test]
fn refuses_invalid_cache_entries_without_deleting_legacy_copies() {
    let temp = tempfile::tempdir().unwrap();
    let fixture = Fixture::new(temp.path());
    let cache = temp.path().join("cache");
    fs::create_dir(&cache).unwrap();
    let version = fs::read_to_string(fixture.resources.join("build-id")).unwrap();
    let legacy = cache.join(&version);
    fs::create_dir(&legacy).unwrap();
    assert_eq!(
        install_runtime(&fixture.resources, &cache).unwrap().0,
        legacy
    );
    let lease = legacy.join(RUNTIME_LEASE);
    fs::create_dir(&lease).unwrap();
    assert!(install_runtime(&fixture.resources, &cache).is_err());
    fs::remove_dir_all(&legacy).unwrap();
    fs::write(&legacy, "collision").unwrap();
    assert!(install_runtime(&fixture.resources, &cache).is_err());
    assert!(!cache.join(".staging").exists());
    prune_unused_runtimes(&cache.join("missing"), &version);
    let unrelated = cache.join("unrelated");
    fs::create_dir(&unrelated).unwrap();
    let build_file = cache.join("d".repeat(64));
    fs::write(&build_file, "not a runtime").unwrap();
    prune_unused_runtimes(&cache, &version);
    assert!(unrelated.is_dir());
    assert!(build_file.is_file());
}

#[test]
fn discovers_development_checkout_or_packaged_resources() {
    let temp = tempfile::tempdir().unwrap();
    let data = temp.path().join("data");
    assert!(DaemonLaunch::discover_at(
        temp.path().into(),
        data.clone(),
        #[cfg(debug_assertions)]
        None
    )
    .is_none());
    let fixture = Fixture::new(temp.path());
    let launch = fixture.launch();
    assert_eq!(launch.default_workspace(), fixture.workspace);
    let command = launch.command(&fixture.workspace).unwrap();
    assert_eq!(command.get_current_dir(), Some(fixture.workspace.as_path()));
    assert!(command
        .get_program()
        .to_str()
        .unwrap()
        .contains("daemon-runtime"));
    #[cfg(debug_assertions)]
    {
        let checkout =
            DaemonLaunch::discover_at(temp.path().into(), data, Some("fixture-node".into()))
                .unwrap();
        assert!(checkout.default_workspace().ends_with(".entra-data"));
        let command = checkout.command(temp.path()).unwrap();
        assert_eq!(command.get_program(), "fixture-node");
        assert_eq!(command.get_args().next().unwrap(), "--import");
    }
}

fn controlled_process() -> (ManagedDaemon, watch::Sender<bool>, tokio::net::UnixStream) {
    let (control, peer) = tokio::net::UnixStream::pair().unwrap();
    let (completed, exited) = watch::channel(false);
    (
        ManagedDaemon {
            exited,
            control,
            stop_requested: false,
            stopping: false,
        },
        completed,
        peer,
    )
}

#[tokio::test(start_paused = true)]
async fn managed_shutdown_handles_an_unresponsive_peer_and_retry() {
    let (mut process, completed, mut peer) = controlled_process();
    assert_eq!(
        process.stop().await.err().as_deref(),
        Some("守护进程没有响应退出请求")
    );
    assert_eq!(peer.read_u8().await.unwrap(), 0);
    peer.write_u8(0).await.unwrap();
    assert_eq!(
        process.stop().await.err().as_deref(),
        Some("守护进程正在退出，请稍后重试")
    );
    completed.send(true).unwrap();
    process.stop().await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn managed_shutdown_handles_closed_control_and_monitor_channels() {
    let (mut process, completed, peer) = controlled_process();
    // Closing the descriptor alone can leave the peer open in a concurrently forked child.
    let peer = peer.into_std().unwrap();
    let inherited_peer = peer.try_clone().unwrap();
    peer.shutdown(std::net::Shutdown::Both).unwrap();
    drop(peer);
    drop(completed);
    assert_eq!(
        process.stop().await.err().as_deref(),
        Some("无法确认守护进程已退出")
    );
    drop(inherited_peer);
}

#[tokio::test]
async fn legacy_shutdown_preserves_a_process_with_an_unreleased_lock() {
    let temp = tempfile::tempdir().unwrap();
    let fixture = Fixture::new(temp.path());
    fixture.configure(json!({"ignoreTermination": true}));
    let (port, reserved) = available_port().await;
    drop(reserved);
    let child = fixture.start_legacy(port).await;
    let launch = fixture.launch();
    let owner = launch.legacy_daemon(&fixture.workspace).unwrap();
    time::pause();
    assert_eq!(
        launch
            .stop_legacy(&fixture.workspace, &owner)
            .await
            .err()
            .as_deref(),
        Some("守护进程正在退出，请稍后重试")
    );
    assert_eq!(
        launch.legacy_daemon(&fixture.workspace).unwrap().pid as u32,
        child.0.id()
    );
}

#[test]
fn recognizes_the_exact_legacy_command_with_spaces_in_the_installation_path() {
    let cache = Path::new("/tmp/test fixture/daemon-runtime");
    let build = "a".repeat(64);
    let version = cache.join(&build);
    let node = version.join("node");
    let args = format!(
        "{} --no-global-search-paths {}",
        node.display(),
        version.join("server.mjs").display()
    );
    assert!(legacy_command_matches(&args, cache).is_some());
    for invalid in [
        format!("{args} --desktop-control"),
        args.replace(&build, "invalid-build-id"),
        args.replace("daemon-runtime/", "daemon-runtime-other/"),
        "/usr/bin/node apps/server/src/index.ts".to_owned(),
    ] {
        assert!(legacy_command_matches(&invalid, cache).is_none());
    }
}

#[test]
fn exposes_the_child_control_descriptor_without_replacing_stdin() {
    if std::env::var_os("ENTRA_TEST_CONTROL_FD_CHILD").is_none() {
        let status = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "daemon_launch::tests::exposes_the_child_control_descriptor_without_replacing_stdin"])
            .env("ENTRA_TEST_CONTROL_FD_CHILD", "1")
            .stdout(Stdio::null())
            .status().unwrap();
        assert!(status.success());
        return;
    }
    let (control, replaced) = UnixStream::pair().unwrap();
    let source = control.as_raw_fd();
    let destination = replaced.as_raw_fd();
    unsafe {
        assert_eq!(
            libc::fcntl(source, libc::F_GETFD) & libc::FD_CLOEXEC,
            libc::FD_CLOEXEC
        );
        expose_control_socket(source, source).unwrap();
        assert_eq!(libc::fcntl(source, libc::F_GETFD) & libc::FD_CLOEXEC, 0);
        expose_control_socket(source, destination).unwrap();
        assert_eq!(
            libc::fcntl(destination, libc::F_GETFD) & libc::FD_CLOEXEC,
            0
        );
        assert_eq!(
            expose_control_socket(-1, destination)
                .unwrap_err()
                .raw_os_error(),
            Some(libc::EBADF)
        );
    }
}

#[tokio::test]
async fn reports_a_daemon_that_never_becomes_ready() {
    let temp = tempfile::tempdir().unwrap();
    let fixture = Fixture::new(temp.path());
    fixture.configure(json!({"offline": true}));
    let launch = fixture.launch();
    let client = Client::builder().no_proxy().build().unwrap();
    let (port, _reservation) = reserve_loopback_port();
    time::pause();
    let result = launch.start(&client, port, &fixture.workspace).await;
    assert!(result.err().unwrap().starts_with("守护进程未及时就绪"));
}

#[test]
fn startup_deadline_tracks_owned_migration_only() {
    assert_eq!(startup_grace(""), Duration::from_secs(20));
    assert!(startup_grace("migration") > Duration::from_secs(20));
    assert!(startup_grace("runners") > Duration::from_secs(60));
    assert_eq!(startup_grace("bogus"), Duration::from_secs(20));
}
