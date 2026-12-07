use reqwest::{Client, Response};
use std::{
    env, fs, io,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::Duration,
};
use tokio::{sync::oneshot, time};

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
            .stdin(Stdio::null())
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
                    .arg(root.join("apps/server/src/index.ts"));
                Ok(command)
            }
            LaunchSource::Bundle(resources) => {
                let directory = if env::var_os("APPIMAGE").is_some() {
                    // AppImage resources live on a mount that can vanish with the window.
                    install_runtime(resources, &self.app_data.join("daemon-runtime"))?
                } else {
                    resources.clone()
                };
                let mut command = Command::new(directory.join("node"));
                command
                    .current_dir(workspace)
                    .arg("--no-global-search-paths")
                    .arg(directory.join("server.mjs"));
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

fn install_runtime(resources: &Path, destination: &Path) -> io::Result<PathBuf> {
    let version = fs::read_to_string(resources.join("build-id"))?;
    let version = version.trim();
    if version.len() != 64 || !version.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Invalid daemon build ID",
        ));
    }
    let installed = destination.join(version);
    if !installed.is_dir() {
        let staged = destination.join(format!(".installing-{}", uuid::Uuid::new_v4()));
        let result = copy_tree(resources, &staged).and_then(|_| fs::rename(&staged, &installed));
        if let Err(err) = result {
            let _ = fs::remove_dir_all(&staged);
            if !installed.is_dir() {
                return Err(err);
            }
        }
    }
    Ok(installed)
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
