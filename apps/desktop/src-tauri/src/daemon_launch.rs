use reqwest::{Client, Response};
#[cfg(unix)]
use std::os::unix::{
    io::{AsRawFd, RawFd},
    net::UnixStream,
    process::CommandExt,
};
use std::{
    env, fs, io,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    sync::watch,
    time,
};

#[cfg(unix)]
const RUNTIME_LEASE: &str = ".in-use";
pub(crate) const DAEMON_BUSY: &str = "local-daemon-busy";

pub(crate) struct ManagedDaemon {
    exited: watch::Receiver<bool>,
    #[cfg(unix)]
    control: tokio::net::UnixStream,
    #[cfg(windows)]
    control: tokio::net::windows::named_pipe::NamedPipeServer,
    stop_requested: bool,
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
    pub(crate) direct_bundle: bool,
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

    pub(crate) async fn start(
        &self,
        client: &Client,
        port: u16,
        directory: &Path,
    ) -> Result<ManagedDaemon, String> {
        private_directory(directory).map_err(|err| format!("无法创建工作区目录：{err}"))?;
        let directory =
            dunce::canonicalize(directory).map_err(|err| format!("无法打开工作区目录：{err}"))?;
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
        #[cfg(unix)]
        let (control, child_control) = {
            let (control, child_control) = UnixStream::pair().map_err(|err| err.to_string())?;
            control
                .set_nonblocking(true)
                .map_err(|err| err.to_string())?;
            let control =
                tokio::net::UnixStream::from_std(control).map_err(|err| err.to_string())?;
            let fd = child_control.as_raw_fd();
            // Keep the runtime's stdin lease. The daemon only uses FD 3 for lifecycle requests.
            unsafe {
                command.pre_exec(move || expose_control_socket(fd, 3));
            }
            (control, child_control)
        };
        #[cfg(windows)]
        let control = {
            use std::os::windows::process::CommandExt;
            use tokio::net::windows::named_pipe::ServerOptions;
            let name = format!(r"\\.\pipe\entra-{}", uuid::Uuid::new_v4());
            let pipe = ServerOptions::new()
                .first_pipe_instance(true)
                .reject_remote_clients(true)
                .create(&name)
                .map_err(|err| err.to_string())?;
            command
                .creation_flags(0x08000000) // CREATE_NO_WINDOW
                .env_remove("WEBVIEW2_USER_DATA_FOLDER")
                .env_remove("WEBVIEW2_BROWSER_EXECUTABLE_FOLDER")
                .env("ENTRA_DESKTOP_CONTROL_PIPE", name);
            pipe
        };
        command
            .arg("--desktop-control")
            .env("HOST", "127.0.0.1")
            .env("PORT", port.to_string())
            .env("ENTRA_DATA_DIR", &directory)
            .stdout(log)
            .stderr(stderr);
        // The control socket coordinates shutdown even when a terminal interrupts the desktop.
        #[cfg(unix)]
        command.process_group(0);
        let mut child = command
            .spawn()
            .map_err(|err| format!("无法启动 ENTRA 守护进程：{err}"))?;
        drop(command);
        #[cfg(unix)]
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

        let started = time::Instant::now();
        let mut phase = String::new();
        let mut deadline = started + startup_grace("");
        let limit = started + Duration::from_secs(180);
        loop {
            if let Ok(response) = health(client, port).await {
                if response.status().is_success()
                    && lock_owner(&directory).is_some_and(|owner| owner.pid as u32 == pid)
                {
                    #[cfg(windows)]
                    {
                        use std::os::windows::io::AsRawHandle;
                        use windows_sys::Win32::System::Pipes::GetNamedPipeClientProcessId;
                        time::timeout(Duration::from_secs(5), process.control.connect())
                            .await
                            .map_err(|_| "守护进程控制管道连接超时")?
                            .map_err(|err| err.to_string())?;
                        let mut peer = 0;
                        // Only exchange lifecycle messages with the child holding this workspace.
                        if unsafe {
                            GetNamedPipeClientProcessId(process.control.as_raw_handle(), &mut peer)
                        } == 0
                            || peer != pid
                        {
                            return Err("守护进程控制管道身份不匹配".into());
                        }
                    }
                    return Ok(process);
                }
                return Err("端口已由另一个进程占用".into());
            }
            if process.exited() {
                return Err(format!("守护进程启动失败，日志位于 {}", log_path.display()));
            }
            // The lock marker belongs to this launch and remains readable during synchronous SQLite work.
            if let Some(owner) = lock_owner(&directory).filter(|owner| owner.pid as u32 == pid) {
                if let Ok(contents) = fs::read_to_string(owner.marker) {
                    if let Some(next) = contents.lines().last().filter(|next| *next != phase) {
                        phase = next.to_owned();
                        deadline = limit.min(time::Instant::now() + startup_grace(next));
                    }
                }
            }
            if time::Instant::now() >= deadline {
                return Err(format!(
                    "守护进程未及时就绪（阶段 {}），日志位于 {}",
                    if phase.is_empty() { "启动" } else { &phase },
                    log_path.display()
                ));
            }
            time::sleep(Duration::from_millis(150)).await;
        }
    }

    #[cfg(windows)]
    pub(crate) fn legacy_daemon(&self, _: &Path) -> Option<LegacyDaemon> {
        None
    }

    #[cfg(unix)]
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
        #[cfg(target_os = "macos")]
        if let LaunchSource::Bundle(directory) = &self.source {
            if bundle_command_matches(command, directory)
                && bundle_process_matches(owner.pid, directory)
            {
                return Some(LegacyDaemon {
                    direct_bundle: true,
                    ..owner
                });
            }
        }
        legacy_command_matches(command, &cache)?;
        Some(owner)
    }

    pub(crate) fn prepare_replacement(&self, workspace: &Path) -> Result<(), String> {
        // Stage the current runtime before signalling a healthy existing service.
        let command = self
            .command(workspace)
            .map_err(|err| format!("新版准备失败，原服务继续运行：{err}"))?;
        let executable = Path::new(command.get_program());
        if !executable.is_file() || !executable.with_file_name("server.mjs").is_file() {
            return Err("新版文件不完整，原服务继续运行".into());
        }
        Ok(())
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
                #[cfg(unix)]
                let (directory, lease) =
                    install_runtime(resources, &self.app_data.join("daemon-runtime"))?;
                #[cfg(windows)]
                let (directory, lease) = (resources, Stdio::null());
                let mut command =
                    Command::new(directory.join(if cfg!(windows) { "node.exe" } else { "node" }));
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

#[cfg(target_os = "macos")]
fn bundle_command_matches(command: &str, directory: &Path) -> bool {
    let node = directory.join("node");
    let entry = directory.join("server.mjs");
    directory.ends_with("Contents/Resources/daemon")
        && [
            format!("{} {}", node.display(), entry.display()),
            format!(
                "{} --no-global-search-paths {}",
                node.display(),
                entry.display()
            ),
        ]
        .contains(&command.to_owned())
}

#[cfg(target_os = "macos")]
fn bundle_process_matches(pid: i32, directory: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let mut path = [0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    let length = unsafe { libc::proc_pidpath(pid, path.as_mut_ptr().cast(), path.len() as u32) };
    length > 0
        && path.get(..length as usize) == Some(directory.join("node").as_os_str().as_bytes())
        && fs::canonicalize(directory.join("node")).is_ok_and(|p| p == directory.join("node"))
}

#[cfg(target_os = "macos")]
pub(crate) fn owns_listener(owner: &LegacyDaemon, port: u16) -> bool {
    if !owner.direct_bundle {
        return true;
    }
    let pid = owner.pid.to_string();
    let uid = unsafe { libc::geteuid() }.to_string();
    Command::new("/usr/sbin/lsof")
        .args([
            "-nP",
            "-a",
            "-p",
            &pid,
            "-u",
            &uid,
            &format!("-iTCP@127.0.0.1:{port}"),
            "-sTCP:LISTEN",
            "-t",
        ])
        .output()
        .is_ok_and(|out| out.status.success() && String::from_utf8_lossy(&out.stdout).trim() == pid)
}

#[cfg(unix)]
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

fn startup_grace(phase: &str) -> Duration {
    match phase {
        "opening" | "preflight" | "backup" | "migration" => Duration::from_secs(120),
        "services" | "runners" | "activation" => Duration::from_secs(65),
        _ => Duration::from_secs(20),
    }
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
        direct_bundle: false,
    })
}

pub(crate) async fn health(client: &Client, port: u16) -> reqwest::Result<Response> {
    client
        .get(format!("http://127.0.0.1:{port}/health"))
        // Windows can take just over two seconds to report a refused loopback
        // connection. Let connect finish so an idle port triggers daemon startup.
        .timeout(Duration::from_secs(if cfg!(windows) { 5 } else { 2 }))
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

#[cfg(unix)]
fn is_build_id(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

#[cfg(unix)]
fn runtime_lease(path: &Path) -> io::Result<fs::File> {
    fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(path.join(RUNTIME_LEASE))
}

#[cfg(unix)]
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

#[cfg(unix)]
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

#[cfg(unix)]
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
