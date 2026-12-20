use super::*;
use serde_json::{json, Value};
use std::{
    os::unix::fs::{symlink, PermissionsExt},
    process::Child,
};

const BUILD_ID: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const LEGACY_ID: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

pub(crate) struct Fixture {
    pub(crate) resources: PathBuf,
    pub(crate) app_data: PathBuf,
    pub(crate) workspace: PathBuf,
    node: PathBuf,
}

impl Fixture {
    pub(crate) fn new(root: &Path) -> Self {
        let resources = root.join("resources").join("daemon");
        let app_data = fs::canonicalize(root).unwrap().join("app-data");
        let workspace = app_data.join("workspace");
        fs::create_dir_all(&resources).unwrap();
        fs::create_dir_all(&workspace).unwrap();
        let node = env::split_paths(&env::var_os("PATH").unwrap())
            .map(|path| path.join("node"))
            .find(|path| path.is_file())
            .expect("Node 24 is required for the ENTRA daemon protocol fixture");
        let escaped = node.to_str().unwrap().replace('\'', "'\\''");
        fs::write(
            resources.join("node"),
            format!("#!/bin/sh\nexec '{escaped}' \"$@\"\n"),
        )
        .unwrap();
        fs::set_permissions(resources.join("node"), fs::Permissions::from_mode(0o700)).unwrap();
        fs::write(
            resources.join("server.mjs"),
            "await import('./mock-daemon.cjs');\n",
        )
        .unwrap();
        fs::write(
            resources.join("mock-daemon.cjs"),
            include_bytes!("mock-daemon.cjs"),
        )
        .unwrap();
        fs::write(resources.join("build-id"), BUILD_ID).unwrap();
        let result = Self {
            resources,
            app_data,
            workspace,
            node,
        };
        result.configure(json!({ "version": "1.2.0-fixture" }));
        result
    }

    pub(crate) fn launch(&self) -> DaemonLaunch {
        DaemonLaunch::discover_at(
            self.resources.parent().unwrap().into(),
            self.app_data.clone(),
            #[cfg(debug_assertions)]
            None,
        )
        .unwrap()
    }

    pub(crate) fn configure(&self, json: Value) {
        let temporary = self.workspace.join("fixture.next.json");
        fs::write(&temporary, json.to_string()).unwrap();
        fs::rename(temporary, self.workspace.join("fixture.json")).unwrap();
    }

    #[cfg(target_os = "macos")]
    pub(crate) async fn start_direct_bundle(&mut self, port: u16) -> ChildGuard {
        let directory = self
            .app_data
            .join("Test ENTRA.app/Contents/Resources/daemon");
        fs::create_dir_all(directory.parent().unwrap()).unwrap();
        fs::rename(&self.resources, &directory).unwrap();
        self.resources = directory;
        fs::copy(&self.node, self.resources.join("node")).unwrap();
        self.start_unmanaged(&self.resources, port).await
    }

    pub(crate) async fn start_legacy(&self, port: u16) -> ChildGuard {
        let older = self.app_data.join("daemon-runtime").join(LEGACY_ID);
        fs::create_dir_all(&older).unwrap();
        symlink(&self.node, older.join("node")).unwrap();
        fs::copy(
            self.resources.join("mock-daemon.cjs"),
            older.join("mock-daemon.cjs"),
        )
        .unwrap();
        fs::copy(self.resources.join("server.mjs"), older.join("server.mjs")).unwrap();
        self.start_unmanaged(&older, port).await
    }

    async fn start_unmanaged(&self, older: &Path, port: u16) -> ChildGuard {
        let child = Command::new(older.join("node"))
            .arg("--no-global-search-paths")
            .arg(older.join("server.mjs"))
            .env("ENTRA_DATA_DIR", &self.workspace)
            .env("PORT", port.to_string())
            .env_remove("NODE_OPTIONS")
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        let mut guard = ChildGuard(child);
        let client = Client::new();
        // macOS can take several seconds to verify a freshly copied executable.
        time::timeout(Duration::from_secs(15), async {
            loop {
                if let Some(status) = guard.0.try_wait().unwrap() {
                    panic!("fixture exited before readiness: {status}");
                }
                if health(&client, port)
                    .await
                    .is_ok_and(|response| response.status().is_success())
                {
                    assert_eq!(
                        lock_owner(&self.workspace).unwrap().pid as u32,
                        guard.0.id()
                    );
                    break;
                }
                time::sleep(Duration::from_millis(15)).await;
            }
        })
        .await
        .unwrap();
        guard
    }
}

pub(crate) struct ChildGuard(pub(crate) Child);

impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
