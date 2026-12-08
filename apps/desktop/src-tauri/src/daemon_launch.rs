use reqwest::{Client, Response};
use std::{
    env, fs, io,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::Duration,
};
use tokio::{sync::watch, time};
#[cfg(unix)]
use {
    std::os::unix::{
        io::{AsRawFd, RawFd},
        net::UnixStream,
        process::CommandExt,
    },
    tokio::io::{AsyncReadExt, AsyncWriteExt},
};

const RUNTIME_LEASE: &str = ".in-use";
pub(crate) const DAEMON_BUSY: &str = "local-daemon-busy";

pub(crate) struct ManagedDaemon {
    exited: watch::Receiver<bool>,
    #[cfg(unix)]
    control: tokio::net::UnixStream,
    #[cfg(unix)]
    stop_requested: bool,
    #[cfg(unix)]
    stopping: bool,
}

impl ManagedDaemon {
    pub(crate) fn exited(&self) -> bool {
        *self.exited.borrow()
    }

    pub(crate) async fn stop(&mut self) -> Result<(), String> {
        if self.exited() {
            return Ok(());
        }
        #[cfg(unix)]
        if !self.stopping {
            if !self.stop_requested {
                let result = time::timeout(Duration::from_secs(5), self.control.write_u8(0))
                    .await
                    .map_err(|_| "守护进程没有响应退出请求")?;
                self.stop_requested = result.is_ok();
            }
            if self.stop_requested {
                let reply = time::timeout(Duration::from_secs(5), self.control.read_u8())
                    .await
                    .map_err(|_| "守护进程没有响应退出请求")?;
                if matches!(reply, Ok(1)) {
                    self.stop_requested = false;
                    return Err(DAEMON_BUSY.into());
                }
            }
            self.stopping = true;
        }
        time::timeout(
            Duration::from_secs(20),
            self.exited.wait_for(|exited| *exited),
        )
        .await
        .map_err(|_| "守护进程正在退出，请稍后重试")?
        .map_err(|_| "无法确认守护进程已退出")?;
        Ok(())
    }
}

#[derive(PartialEq, Eq)]
pub(crate) struct LegacyDaemon {
    pid: i32,
    marker: PathBuf,
}

pub(crate) struct DaemonLaunch {
    source: LaunchSource,
    app_data: PathBuf,
}

enum LaunchSource {
    #[cfg(debug_assertions)]
    Checkout {
        node: PathBuf,
        root: PathBuf,
    },
    Bundle(PathBuf),
}

impl DaemonLaunch {
    pub(crate) fn discover(resources: PathBuf, app_data: PathBuf) -> Option<Self> {
        Self::discover_at(
            resources,
            app_data,
            #[cfg(debug_assertions)]
            env::var_os("ENTRA_DESKTOP_DEV_NODE"),
        )
    }

    fn discover_at(
        resources: PathBuf,
        app_data: PathBuf,
        #[cfg(debug_assertions)] node: Option<std::ffi::OsString>,
    ) -> Option<Self> {
        #[cfg(debug_assertions)]
        if let Some(node) = node {
            let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
            return Some(Self {
                source: LaunchSource::Checkout {
                    node: node.into(),
                    root,
                },
                app_data,
            });
        }
        let directory = resources.join("daemon");
        directory.join("server.mjs").is_file().then_some(Self {
            source: LaunchSource::Bundle(directory),
            app_data,
        })
    }

    pub(crate) fn default_workspace(&self) -> PathBuf {
        match &self.source {
            #[cfg(debug_assertions)]
            LaunchSource::Checkout { root, .. } => root.join(".entra-data"),
            LaunchSource::Bundle(_) => self.app_data.join("workspace"),
        }
    }

    #[cfg(unix)]
    pub(crate) async fn start(
        &self,
        client: &Client,
        port: u16,
        directory: &Path,
    ) -> Result<ManagedDaemon, String> {
        private_directory(directory).map_err(|err| format!("无法创建工作区目录：{err}"))?;
        let directory =
            fs::canonicalize(directory).map_err(|err| format!("无法打开工作区目录：{err}"))?;
        let log_path = directory.join("daemon.log");
        let mut log_options = fs::OpenOptions::new();
        log_options.create(true).append(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            log_options.mode(0o600);
        }
        let log = log_options
            .open(&log_path)
            .map_err(|err| format!("无法写入守护进程日志：{err}"))?;
        let stderr = log
            .try_clone()
            .map_err(|err| format!("无法打开守护进程日志：{err}"))?;
        let mut command = self
            .command(&directory)
            .map_err(|err| format!("无法准备 ENTRA 守护进程：{err}"))?;
        let (control, child_control) = UnixStream::pair().map_err(|err| err.to_string())?;
        control
            .set_nonblocking(true)
            .map_err(|err| err.to_string())?;
        let control = tokio::net::UnixStream::from_std(control).map_err(|err| err.to_string())?;
        let fd = child_control.as_raw_fd();
        // Keep the runtime's stdin lease. The daemon only uses FD 3 for lifecycle requests.
        unsafe {
            command.pre_exec(move || expose_control_socket(fd, 3));
        }
        command
            .arg("--desktop-control")
            .env("HOST", "127.0.0.1")
            .env("PORT", port.to_string())
            .env("ENTRA_DATA_DIR", &directory)
            .stdout(log)
            .stderr(stderr);
        // The control socket coordinates shutdown even when a terminal interrupts the desktop.
        command.process_group(0);
        let mut child = command
            .spawn()
            .map_err(|err| format!("无法启动 ENTRA 守护进程：{err}"))?;
        drop(command);
        drop(child_control);
        let pid = child.id();
        let (completed, exited) = watch::channel(false);
        std::thread::spawn(move || {
            if child.wait().is_ok() {
                let _ = completed.send(true);
            }
        });
        let process = ManagedDaemon {
            exited,
            control,
            stop_requested: false,
            stopping: false,
        };

        let deadline = time::Instant::now() + Duration::from_secs(20);
        loop {
            if let Ok(response) = health(client, port).await {
                if response.status().is_success()
                    && lock_owner(&directory).is_some_and(|owner| owner.pid as u32 == pid)
                {
                    return Ok(process);
                }
                return Err("端口已由另一个进程占用".into());
            }
            if process.exited() {
                return Err(format!("守护进程启动失败，日志位于 {}", log_path.display()));
            }
            if time::Instant::now() >= deadline {
                return Err(format!(
                    "守护进程未及时就绪，日志位于 {}",
                    log_path.display()
                ));
            }
            time::sleep(Duration::from_millis(150)).await;
        }
    }

    #[cfg(not(unix))]
    pub(crate) async fn start(
        &self,
        _: &Client,
        _: u16,
        _: &Path,
    ) -> Result<ManagedDaemon, String> {
        Err("This platform cannot start the bundled ENTRA daemon".into())
    }

    pub(crate) fn legacy_daemon(&self, workspace: &Path) -> Option<LegacyDaemon> {
        let owner = lock_owner(workspace)?;
        let process = Command::new("/bin/ps")
            .args(["-ww", "-p", &owner.pid.to_string(), "-o", "command="])
            .output()
            .ok()?;
        if !process.status.success() {
            return None;
        }
        let command = std::str::from_utf8(&process.stdout).ok()?.trim_end();
        let cache = self.app_data.join("daemon-runtime");
        legacy_command_matches(command, &cache)?;
        Some(owner)
    }

    pub(crate) async fn stop_legacy(
        &self,
        workspace: &Path,
        owner: &LegacyDaemon,
    ) -> Result<(), String> {
        if self.legacy_daemon(workspace).as_ref() != Some(owner) {
            return Err("守护进程已经变化，请重试".into());
        }
        #[cfg(unix)]
        if unsafe { libc::kill(owner.pid, libc::SIGTERM) } == 0 {
            let deadline = time::Instant::now() + Duration::from_secs(20);
            while owner.marker.exists() {
                if time::Instant::now() >= deadline {
                    return Err("守护进程正在退出，请稍后重试".into());
                }
                time::sleep(Duration::from_millis(100)).await;
            }
            return Ok(());
        }
        Err("无法安全停止旧版守护进程".into())
    }

    fn command(&self, workspace: &Path) -> io::Result<Command> {
        match &self.source {
            #[cfg(debug_assertions)]
            LaunchSource::Checkout { node, root } => {
                let mut command = Command::new(node);
                command
                    .current_dir(root)
                    .args(["--import", "tsx"])
                    .arg(root.join("apps/server/src/index.ts"))
                    .stdin(Stdio::null());
                Ok(command)
            }
            LaunchSource::Bundle(resources) => {
                // AppImage mounts and app bundles can be replaced independently of a running process.
                let (directory, lease) =
                    install_runtime(resources, &self.app_data.join("daemon-runtime"))?;
                let mut command = Command::new(directory.join("node"));
                command
                    .current_dir(workspace)
                    .arg("--no-global-search-paths")
                    .arg(directory.join("server.mjs"))
                    .stdin(lease);
                command
                    .env_remove("APPIMAGE")
                    .env_remove("APPDIR")
                    .env_remove("NODE_OPTIONS")
                    .env_remove("NODE_PATH");
                if env::var_os("ENTRA_WEB_DIR").is_none() {
                    command.env("ENTRA_WEB_DIR", directory.join("web"));
                }
                Ok(command)
            }
        }
    }
}

#[cfg(unix)]
// In the child, keep the runtime's stdin lease and pass lifecycle requests on a separate socket.
unsafe fn expose_control_socket(source: RawFd, destination: RawFd) -> io::Result<()> {
    let result = if source == destination {
        unsafe { libc::fcntl(source, libc::F_SETFD, 0) }
    } else {
        unsafe { libc::dup2(source, destination) }
    };
    if result < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn legacy_command_matches(command: &str, cache: &Path) -> Option<()> {
    let args = command.strip_prefix(cache.to_str()?)?.strip_prefix('/')?;
    let (id, _) = args.split_once('/')?;
    if !is_build_id(id) {
        return None;
    }
    let runtime = cache.join(id);
    // Previous desktop releases spawned this exact command. Source and user-managed
    // daemons, and children of another current desktop instance, have different arguments.
    let expected = format!(
        "{} --no-global-search-paths {}",
        runtime.join("node").display(),
        runtime.join("server.mjs").display()
    );
    (command == expected).then_some(())
}

fn lock_owner(workspace: &Path) -> Option<LegacyDaemon> {
    let lock = workspace.join(".daemon.lock");
    if !fs::symlink_metadata(&lock).ok()?.is_dir() {
        return None;
    }
    let mut entries = fs::read_dir(lock).ok()?;
    let entry = entries.next()?.ok()?;
    if entries.next().is_some() || !entry.file_type().ok()?.is_file() {
        return None;
    }
    let name = entry.file_name();
    let (pid, nonce) = name.to_str()?.strip_suffix(".pid")?.split_once('-')?;
    uuid::Uuid::parse_str(nonce).ok()?;
    let pid = pid.parse::<i32>().ok()?;
    (pid > 1).then(|| LegacyDaemon {
        pid,
        marker: entry.path(),
    })
}

pub(crate) async fn health(client: &Client, port: u16) -> reqwest::Result<Response> {
    client
        .get(format!("http://127.0.0.1:{port}/health"))
        .timeout(Duration::from_secs(2))
        .send()
        .await
}

fn private_directory(path: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path)
}

fn is_build_id(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn runtime_lease(path: &Path) -> io::Result<fs::File> {
    fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(path.join(RUNTIME_LEASE))
}

fn install_runtime(resources: &Path, destination: &Path) -> io::Result<(PathBuf, Stdio)> {
    let version = fs::read_to_string(resources.join("build-id"))?;
    let version = version.trim();
    if !is_build_id(version) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Invalid daemon build ID",
        ));
    }
    private_directory(destination)?;
    let preparation = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(destination.join(".prepare.lock"))?;
    preparation.lock()?;
    let staged = destination.join(".staging");
    match fs::remove_dir_all(&staged) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    let installed = destination.join(version);
    if !installed.is_dir() {
        let result = copy_tree(resources, &staged)
            .and_then(|_| fs::File::create_new(staged.join(RUNTIME_LEASE)))
            .and_then(|_| fs::rename(&staged, &installed));
        if let Err(error) = result {
            let _ = fs::remove_dir_all(&staged);
            return Err(error);
        }
    }
    let lease = match runtime_lease(&installed) {
        Ok(file) => {
            file.lock_shared()?;
            // Empty stdin keeps the lease open in the daemon after the window exits.
            Stdio::from(file)
        }
        // Older desktop builds did not register usage of their installed copies.
        Err(error) if error.kind() == io::ErrorKind::NotFound => Stdio::null(),
        Err(error) => return Err(error),
    };
    prune_unused_runtimes(destination, version);
    Ok((installed, lease))
}

fn prune_unused_runtimes(destination: &Path, current: &str) {
    let Ok(entries) = fs::read_dir(destination) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        if !name
            .to_str()
            .is_some_and(|id| id != current && is_build_id(id))
            || !entry.file_type().is_ok_and(|kind| kind.is_dir())
        {
            continue;
        }
        let path = entry.path();
        if let Ok(lease) = runtime_lease(&path) {
            if lease.try_lock().is_ok() {
                let _ = fs::remove_dir_all(path);
            }
        }
    }
}

fn copy_tree(source: &Path, destination: &Path) -> io::Result<()> {
    private_directory(destination)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let target = destination.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_tree(&entry.path(), &target)?;
        } else {
            fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

#[cfg(all(test, unix))]
#[path = "tests/daemon_launch.rs"]
mod tests;

#[cfg(all(test, unix))]
#[path = "tests/mock_daemon.rs"]
pub(crate) mod mock_daemon;
