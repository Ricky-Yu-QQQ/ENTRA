use reqwest::{Client, Response};
use std::{
    env, fs, io,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::Duration,
};
use tokio::{sync::oneshot, time};

const RUNTIME_LEASE: &str = ".in-use";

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
        #[cfg(debug_assertions)]
        if let Some(node) = env::var_os("ENTRA_DESKTOP_DEV_NODE") {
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
    ) -> Result<(), String> {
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
        command
            .env("HOST", "127.0.0.1")
            .env("PORT", port.to_string())
            .env("ENTRA_DATA_DIR", &directory)
            .stdout(log)
            .stderr(stderr);
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            // An interrupt sent to the desktop must not cancel background tasks.
            command.process_group(0);
        }
        let mut child = command
            .spawn()
            .map_err(|err| format!("无法启动 ENTRA 守护进程：{err}"))?;
        drop(command);
        let (completed, exited) = oneshot::channel();
        std::thread::spawn(move || {
            let _ = completed.send(child.wait());
        });

        let deadline = time::Instant::now() + Duration::from_secs(20);
        loop {
            if let Ok(response) = health(client, port).await {
                return response
                    .error_for_status()
                    .map(|_| ())
                    .map_err(|_| "该端口未运行 ENTRA 守护进程".into());
            }
            // Two windows can try to start the same workspace. The losing process exits
            // on the data lock while the other may still be preparing its listener.
            if !exited.is_empty() && !directory.join(".daemon.lock").is_dir() {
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
                // The desktop package can be replaced or unmounted while the daemon is running.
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
mod tests {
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

        let (first, lease) = install_runtime(&resources, &cache)?;
        assert!(!cache.join(".staging").exists());
        let mut daemon = Command::new("/bin/sleep").arg("30").stdin(lease).spawn()?;
        let while_running = (|| {
            fs::write(resources.join("build-id"), &second_version)?;
            install_runtime(&resources, &cache)?;
            Ok::<_, io::Error>(first.is_dir())
        })();
        daemon.kill()?;
        daemon.wait()?;
        assert!(while_running?);

        let (current, _) = install_runtime(&resources, &cache)?;
        assert!(current.is_dir());
        assert!(!first.exists());
        assert!(cache.join(legacy_version).is_dir());
        Ok(())
    }
}
