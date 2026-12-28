use crate::daemon_launch::{self, DaemonLaunch, LegacyDaemon, ManagedDaemon, DAEMON_BUSY};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use ed25519_dalek::{Signature, VerifyingKey};
use futures_util::StreamExt;
use reqwest::{Client, Method, Url};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    env, fs,
    io::Write,
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};
use tauri::{ipc::Channel, State};
use tauri_plugin_dialog::{DialogExt, FilePath};
use tokio::sync::oneshot;
use tokio_tungstenite::{connect_async, tungstenite::client::IntoClientRequest};
use uuid::Uuid;

const MAX_CHAT_ATTACHMENT_BYTES: usize = 4 * 1024 * 1024;
const MEDIA_DEFAULT_CHUNK_BYTES: u64 = 2 * 1024 * 1024;
const MEDIA_MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const MAX_LOCAL_FILE_PATH_LEN: usize = 4096;

#[derive(Clone, Deserialize, Serialize)]
struct Workspace {
    port: u16,
    // Only supplied by the host launching ENTRA. The renderer cannot choose a token file.
    data_dir: Option<PathBuf>,
}

#[derive(Clone)]
struct Session {
    workspace: Workspace,
    connected: bool,
    token: Option<String>,
}

#[derive(Default)]
struct Lifecycle {
    managed: Option<(Workspace, ManagedDaemon)>,
    exiting: bool,
    stopped_for_exit: Option<Workspace>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonStatus {
    version: Option<String>,
    can_restart: bool,
    restart_error: Option<String>,
}

pub struct Daemon {
    client: Client,
    config_path: PathBuf,
    launch: Option<DaemonLaunch>,
    lifecycle: tokio::sync::Mutex<Lifecycle>,
    session: Mutex<Session>,
    stream: Mutex<Option<(u32, oneshot::Sender<()>)>>,
}

impl Daemon {
    pub(crate) fn new(
        config_dir: PathBuf,
        launch: Option<DaemonLaunch>,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        let port = env::var("ENTRA_DESKTOP_PORT").ok();
        let development = cfg!(debug_assertions) && env::var_os("ENTRA_DESKTOP_DEV_NODE").is_some();
        Self::with_environment(
            Self::connection_config(config_dir, development, port.as_deref()),
            launch,
            port.as_deref(),
            env::var_os("ENTRA_DATA_DIR").map(PathBuf::from),
        )
    }

    // Tauri dev and the installed app share an identifier. A preview must never
    // read or replace the installed app's last successful connection.
    fn connection_config(root: PathBuf, development: bool, port: Option<&str>) -> PathBuf {
        if !development {
            return root;
        }
        let port = port
            .and_then(|value| value.parse::<u16>().ok())
            .unwrap_or(3192);
        root.join("development").join(port.to_string())
    }

    fn with_environment(
        config_dir: PathBuf,
        launch: Option<DaemonLaunch>,
        port: Option<&str>,
        data_dir: Option<PathBuf>,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        let config_path = config_dir.join("workspace.json");
        let saved = fs::read(&config_path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok());
        let mut workspace = saved.unwrap_or(Workspace {
            port: 3192,
            data_dir: None,
        });
        #[cfg(windows)]
        // Portable workspaces follow the executable when its directory moves.
        if workspace.data_dir.as_deref() == Some(Path::new("workspace")) {
            workspace.data_dir = launch.as_ref().map(DaemonLaunch::default_workspace);
        }
        if let Some(value) = port {
            let port = value.parse::<u16>()?;
            if port == 0 {
                return Err("ENTRA_DESKTOP_PORT must be positive".into());
            }
            if workspace.port != port {
                workspace.data_dir = None;
            }
            workspace.port = port;
        }
        if let Some(dir) = data_dir {
            workspace.data_dir = Some(dir);
        }
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(4))
            .timeout(Duration::from_secs(60))
            .build()?;
        Ok(Self {
            client,
            config_path,
            launch,
            lifecycle: tokio::sync::Mutex::new(Lifecycle::default()),
            session: Mutex::new(Session {
                workspace,
                connected: false,
                token: None,
            }),
            stream: Mutex::new(None),
        })
    }
    fn credentials(&self) -> Result<(u16, Option<String>), String> {
        let session = self.session.lock().unwrap();
        if !session.connected {
            return Err("Connect to the local workspace first".into());
        }
        Ok((session.workspace.port, session.token.clone()))
    }

    fn workspace_request(
        &self,
        method: Method,
        path: &str,
    ) -> Result<reqwest::RequestBuilder, String> {
        let (port, token) = self.credentials()?;
        let request = self
            .client
            .request(method, format!("http://127.0.0.1:{port}{path}"));
        Ok(match token {
            Some(value) => request.bearer_auth(value),
            None => request,
        })
    }

    async fn start(&self, lifecycle: &mut Lifecycle, workspace: &Workspace) -> Result<(), String> {
        if lifecycle
            .managed
            .as_ref()
            .is_some_and(|(_, process)| !process.exited())
        {
            return Err("桌面已启动一个工作区守护进程".into());
        }
        let launch = self.launch.as_ref().ok_or("未找到内置守护进程")?;
        let dir = workspace.data_dir.as_ref().ok_or("缺少工作区目录")?;
        let process = launch.start(&self.client, workspace.port, dir).await?;
        lifecycle.managed = Some((workspace.clone(), process));
        Ok(())
    }

    async fn legacy_daemon(&self, session: &Session) -> Option<LegacyDaemon> {
        let owner = self
            .launch
            .as_ref()?
            .legacy_daemon(session.workspace.data_dir.as_ref()?)?;
        let status = self.daemon_status(session.workspace.port, None).await;
        is_older_daemon(status.version.as_deref()).then_some(owner)
    }

    async fn start_replacement(
        &self,
        lifecycle: &mut Lifecycle,
        session: &Session,
    ) -> Result<(), String> {
        let dir = session
            .workspace
            .data_dir
            .as_deref()
            .ok_or("缺少工作区目录")?;
        let port = session.workspace.port;
        if let Err(error) = self.start(lifecycle, &session.workspace).await {
            if !daemon_launch::health(&self.client, port)
                .await
                .is_err_and(|err| err.is_connect())
            {
                return Err(format!("新版启动失败，端口状态未确认，未重复启动：{error}"));
            }
            self.start(lifecycle, &session.workspace)
                .await
                .map_err(|retry| {
                    format!("旧服务已停止，新版启动和恢复重试均失败：{error}；{retry}")
                })?;
        }
        verify_workspace(&self.client, port, dir).await?;
        let mut request = self
            .client
            .get(format!("http://127.0.0.1:{port}/api/agents"))
            .timeout(Duration::from_secs(5));
        if let Some(token) = &session.token {
            request = request.bearer_auth(token);
        }
        request
            .send()
            .await
            .and_then(|r| r.error_for_status())
            .map_err(|_| "新版已启动，但重新连接失败")?;
        let status = self.daemon_status(port, None).await;
        if status.version.is_none() {
            return Err("新版已启动，无法确认服务版本".into());
        }
        #[cfg(not(debug_assertions))]
        if status.version.as_deref() != Some(env!("CARGO_PKG_VERSION")) {
            return Err("已重新连接，但服务版本仍与安装版本不一致".into());
        }
        Ok(())
    }

    async fn stop_legacy(&self, session: &Session, owner: &LegacyDaemon) -> Result<(), String> {
        let launch = self.launch.as_ref().ok_or("未找到内置守护进程")?;
        let dir = session
            .workspace
            .data_dir
            .as_ref()
            .ok_or("缺少工作区目录")?;
        let port = session.workspace.port;
        launch.prepare_replacement(dir)?;
        verify_workspace(&self.client, port, dir).await?;

        // Released daemons expose their execution state through the regular authenticated APIs.
        let read = |path| async move {
            let mut request = self
                .client
                .get(format!("http://127.0.0.1:{port}/api/{path}"))
                .timeout(Duration::from_secs(5));
            if let Some(token) = &session.token {
                request = request.bearer_auth(token);
            }
            request
                .send()
                .await?
                .error_for_status()?
                .json::<Value>()
                .await
        };
        let (tasks, conversations) = tokio::try_join!(read("tasks"), read("conversations"))
            .map_err(|_| "无法确认旧版守护进程中是否有任务，请重试")?;
        let tasks = tasks
            .get("tasks")
            .and_then(Value::as_array)
            .ok_or("无法读取本机任务状态")?;
        let conversations = conversations
            .get("conversations")
            .and_then(Value::as_array)
            .ok_or("无法读取本机对话状态")?;
        if tasks.iter().any(|task| {
            matches!(
                task.get("status").and_then(Value::as_str),
                Some("RUNNING" | "WAITING_USER" | "WAITING_APPROVAL" | "WAITING_EXTERNAL")
            )
        }) || conversations.iter().any(|conversation| {
            conversation
                .get("activeRunId")
                .and_then(Value::as_str)
                .is_some()
        }) {
            return Err(DAEMON_BUSY.into());
        }
        #[cfg(target_os = "macos")]
        if !daemon_launch::owns_listener(owner, port) {
            return Err("无法核对内置服务端口归属，原服务继续运行".into());
        }
        launch.stop_legacy(dir, owner).await
    }

    async fn daemon_status(&self, port: u16, restart_error: Option<String>) -> DaemonStatus {
        let version = async {
            let health = daemon_launch::health(&self.client, port)
                .await?
                .error_for_status()?;
            let data = health.json::<Value>().await?;
            Ok::<_, reqwest::Error>(
                data.get("version")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
            )
        }
        .await
        .ok()
        .flatten();
        DaemonStatus {
            version,
            can_restart: restart_error.is_some(),
            restart_error,
        }
    }

    pub(crate) async fn prepare_exit(&self) -> Result<(), String> {
        let mut lifecycle = self.lifecycle.lock().await;
        if lifecycle.exiting {
            return Err("ENTRA 正在退出或更新".into());
        }
        let session = self.session.lock().unwrap().clone();
        lifecycle.stopped_for_exit = if let Some((workspace, process)) = lifecycle
            .managed
            .as_mut()
            .filter(|(_, process)| !process.exited())
        {
            process.stop().await?;
            Some(workspace.clone())
        } else if session.connected {
            if let Some(legacy) = self
                .legacy_daemon(&session)
                .await
                .filter(|owner| !owner.direct_bundle)
            {
                self.stop_legacy(&session, &legacy).await?;
                Some(session.workspace)
            } else {
                None
            }
        } else {
            None
        };
        lifecycle.exiting = true;
        Ok(())
    }

    pub(crate) async fn recover_after_update_failure(&self) -> Result<(), String> {
        let mut lifecycle = self.lifecycle.lock().await;
        lifecycle.exiting = false;
        if let Some(workspace) = lifecycle.stopped_for_exit.take() {
            self.start(&mut lifecycle, &workspace).await?;
        }
        Ok(())
    }

    fn connection_info(&self) -> (u16, bool) {
        let session = self.session.lock().unwrap();
        (
            session.workspace.port,
            session.workspace.data_dir.is_some() || session.connected,
        )
    }

    async fn connect(&self, port: u16, token: Option<String>) -> Result<DaemonStatus, String> {
        if port == 0 {
            return Err("端口无效".into());
        }
        let mut lifecycle = self.lifecycle.lock().await;
        if lifecycle.exiting {
            return Err("ENTRA 正在退出或更新".into());
        }
        let (mut workspace, existing_token) = {
            let session = self.session.lock().unwrap();
            (session.workspace.clone(), session.token.clone())
        };
        let same_port = workspace.port == port;
        if workspace.port != port {
            workspace = Workspace {
                port,
                data_dir: None,
            };
        }
        let mut secret = token;
        if secret
            .as_ref()
            .is_some_and(|value| value.is_empty() || value.len() > 4096)
        {
            return Err("访问令牌无效".into());
        }
        if secret.is_none() {
            if let Some(launch) = self.launch.as_ref().filter(|_| {
                same_port && (workspace.data_dir.is_some() || !self.config_path.is_file())
            }) {
                let default = launch.default_workspace();
                if workspace.data_dir.is_none() && default.join("server-identity.json").is_file() {
                    workspace.data_dir = Some(default.clone());
                }
                if daemon_launch::health(&self.client, port)
                    .await
                    .is_err_and(|error| error.is_connect())
                {
                    workspace.data_dir.get_or_insert(default);
                    self.start(&mut lifecycle, &workspace).await?;
                }
            }
            if let Some(dir) = workspace.data_dir.as_mut() {
                *dir = dunce::canonicalize(&*dir).map_err(|_| "无法打开工作区目录")?;
                verify_workspace(&self.client, port, dir).await?;
            }
        }
        let url = format!("http://127.0.0.1:{port}/api/agents");
        let probe = |credential: Option<&str>| {
            let request = self.client.get(&url);
            match credential {
                Some(value) => request.bearer_auth(value),
                None => request,
            }
        };
        let mut status = probe(secret.as_deref())
            .send()
            .await
            .map_err(|_| "无法连接 ENTRA 守护进程，请检查端口")?;
        if status.status() == reqwest::StatusCode::UNAUTHORIZED && secret.is_none() {
            secret = Some(match workspace.data_dir.as_ref() {
                Some(dir) => workspace_token(dir, env::var("ENTRA_LOCAL_TOKEN"))?,
                None if same_port => existing_token.ok_or("该工作区需要访问令牌")?,
                None => return Err("该工作区需要访问令牌".into()),
            });
            status = probe(secret.as_deref())
                .send()
                .await
                .map_err(|_| "无法连接 ENTRA 守护进程，请检查端口")?;
        }
        if !status.status().is_success() {
            return Err("守护进程拒绝连接，请检查端口和访问令牌".into());
        }
        let response: Value = status.json().await.map_err(|_| "该端口未返回 ENTRA 数据")?;
        if !response.get("agents").is_some_and(Value::is_array) {
            return Err("该服务不是 ENTRA 守护进程".into());
        }
        fs::create_dir_all(self.config_path.parent().unwrap()).map_err(|_| "无法保存工作区设置")?;
        let temp = self
            .config_path
            .with_extension(format!("{}.tmp", Uuid::new_v4()));
        #[cfg(windows)]
        let mut saved = workspace.clone();
        #[cfg(unix)]
        let saved = &workspace;
        #[cfg(windows)]
        if let (Some(dir), Some(launch)) = (&workspace.data_dir, &self.launch) {
            if dunce::canonicalize(launch.default_workspace())
                .as_ref()
                .ok()
                == Some(dir)
            {
                saved.data_dir = Some(PathBuf::from("workspace"));
            }
        }
        fs::write(&temp, serde_json::to_vec(&saved).unwrap())
            .and_then(|_| fs::rename(&temp, &self.config_path))
            .map_err(|_| "无法保存工作区设置")?;
        let session = Session {
            workspace,
            connected: true,
            token: secret,
        };
        let mut restart_error = None;
        if let Some(legacy) = self.legacy_daemon(&session).await {
            match self.stop_legacy(&session, &legacy).await {
                Ok(()) => self.start_replacement(&mut lifecycle, &session).await?,
                Err(error) => restart_error = Some(error),
            }
        }
        let status = self.daemon_status(port, restart_error).await;
        self.stream.lock().unwrap().take();
        *self.session.lock().unwrap() = session;
        Ok(status)
    }

    async fn restart_daemon(&self) -> Result<DaemonStatus, String> {
        let mut lifecycle = self.lifecycle.lock().await;
        if lifecycle.exiting {
            return Err("ENTRA 正在退出或更新".into());
        }
        let session = self.session.lock().unwrap().clone();
        if !session.connected {
            return Err("请先连接本地工作区".into());
        }
        if session.workspace.data_dir.is_none() {
            return Err("缺少工作区目录".into());
        }
        if let Some(legacy) = self.legacy_daemon(&session).await {
            self.stop_legacy(&session, &legacy).await?;
        } else if !daemon_launch::health(&self.client, session.workspace.port)
            .await
            .is_err_and(|error| error.is_connect())
        {
            return Err("当前端口没有需要替换的内置守护进程".into());
        }
        self.start_replacement(&mut lifecycle, &session).await?;
        Ok(self.daemon_status(session.workspace.port, None).await)
    }

    async fn api_request(
        &self,
        method: String,
        path: String,
        body: Option<Value>,
    ) -> Result<Reply, String> {
        if !path.starts_with("/api/") || path.contains(['#', '\\']) || path.contains("..") {
            return Err("无效的 ENTRA API 路径".into());
        }
        let verb = match method.as_str() {
            "GET" => Method::GET,
            "POST" => Method::POST,
            "PATCH" => Method::PATCH,
            "DELETE" => Method::DELETE,
            _ => return Err("不支持的请求方法".into()),
        };
        let mut request = self.workspace_request(verb, &path)?;
        if let Some(value) = body {
            request = request.json(&value);
        }
        let response = request.send().await.map_err(|_| "守护进程连接中断")?;
        Ok(Reply {
            status: response.status().as_u16(),
            body: response.text().await.map_err(|_| "读取响应失败")?,
        })
    }

    async fn stream_events(
        &self,
        id: u32,
        cursor: Cursor,
        frames: Channel<String>,
    ) -> Result<(), String> {
        let (port, token) = self.credentials()?;
        let mut url = Url::parse(&format!("ws://127.0.0.1:{port}/ws")).unwrap();
        {
            let mut query = url.query_pairs_mut();
            query.append_pair("compact", "1");
            query.append_pair("lastSeq", &cursor.last_seq.to_string());
            if let Some(value) = cursor.journal_generation {
                query.append_pair("journalGeneration", &value);
            }
            if let Some(value) = cursor.last_event_id {
                query.append_pair("lastEventId", &value);
            }
        }
        let mut request = url
            .as_str()
            .into_client_request()
            .map_err(|_| "无效的事件请求")?;
        if let Some(value) = token {
            request.headers_mut().insert(
                "Authorization",
                format!("Bearer {value}")
                    .parse()
                    .map_err(|_| "令牌格式无效")?,
            );
        }
        let (end, mut stop) = oneshot::channel();
        *self.stream.lock().unwrap() = Some((id, end));
        let pump = async {
            let (mut socket, _) = connect_async(request).await.map_err(|_| "事件流连接失败")?;
            while let Some(result) = socket.next().await {
                let frame = result.map_err(|_| "事件流已断开")?;
                if frame.is_close() {
                    break;
                }
                if frame.is_text() && frames.send(frame.into_text().unwrap().to_string()).is_err() {
                    break;
                }
            }
            Ok(())
        };
        tokio::select! { result = pump => result, _ = &mut stop => Ok(()) }
    }

    fn close_stream(&self, id: u32) {
        let mut stream = self.stream.lock().unwrap();
        if stream.as_ref().is_some_and(|current| current.0 == id) {
            stream.take();
        }
    }

    pub(crate) async fn handle_media_scheme_request(
        &self,
        webview_label: &str,
        request: &tauri::http::Request<Vec<u8>>,
    ) -> tauri::http::Response<Vec<u8>> {
        if webview_label != "main" {
            return media_error_response(403, "Main window required");
        }
        if request.uri().query().is_some() {
            return media_error_response(403, "Query strings are not allowed");
        }
        let range = request
            .headers()
            .get("range")
            .and_then(|value| value.to_str().ok());
        self.media_proxy(request.method().as_str(), request.uri().path(), range)
            .await
    }

    pub(crate) async fn media_proxy(
        &self,
        method: &str,
        path: &str,
        range: Option<&str>,
    ) -> tauri::http::Response<Vec<u8>> {
        let verb = match method {
            "GET" => Method::GET,
            "HEAD" => Method::HEAD,
            _ => return media_error_response(405, "Method Not Allowed"),
        };
        if let Err(message) = validate_media_proxy_path(path) {
            return media_error_response(403, message);
        }
        let mut request = match self.workspace_request(verb.clone(), path) {
            Ok(builder) => builder,
            Err(_) => return media_error_response(503, "Local workspace is not connected"),
        };
        if let Some(value) = bound_media_range(range) {
            request = request.header("Range", value);
        }
        let mut response = match request.send().await {
            Ok(resp) => resp,
            Err(_) => return media_error_response(502, "Daemon connection interrupted"),
        };
        let status = response.status().as_u16();
        let mut builder = tauri::http::Response::builder()
            .status(status)
            .header("Cache-Control", "no-store")
            .header("X-Content-Type-Options", "nosniff")
            .header("Content-Disposition", "attachment");
        for name in ["content-type", "content-range", "accept-ranges"] {
            if let Some(value) = response.headers().get(name).and_then(|v| v.to_str().ok()) {
                builder = builder.header(name, value);
            }
        }
        if verb == Method::HEAD {
            if let Some(value) = response
                .headers()
                .get("content-length")
                .and_then(|v| v.to_str().ok())
            {
                builder = builder.header("content-length", value);
            }
            return builder
                .body(Vec::new())
                .expect("valid media response");
        }
        let mut body = Vec::new();
        loop {
            match response.chunk().await {
                Ok(Some(chunk)) => {
                    if body.len().saturating_add(chunk.len()) > MEDIA_MAX_RESPONSE_BYTES {
                        return media_error_response(
                            413,
                            "Requested media range exceeds proxy chunk limit",
                        );
                    }
                    body.extend_from_slice(&chunk);
                }
                Ok(None) => break,
                Err(_) => return media_error_response(502, "Failed reading media stream"),
            }
        }
        builder = builder.header("content-length", body.len().to_string());
        builder.body(body).expect("valid media response")
    }
}

fn media_error_response(status: u16, message: &str) -> tauri::http::Response<Vec<u8>> {
    tauri::http::Response::builder()
        .status(status)
        .header("Content-Type", "text/plain; charset=utf-8")
        .header("Cache-Control", "no-store")
        .header("X-Content-Type-Options", "nosniff")
        .body(message.as_bytes().to_vec())
        .unwrap()
}

pub(crate) fn validate_media_proxy_path(path: &str) -> Result<(), &'static str> {
    if path.contains(['?', '#', '\\']) || path.contains("..") {
        return Err("Invalid media path");
    }
    let id = path
        .strip_prefix("/api/artifacts/")
        .or_else(|| path.strip_prefix("/api/message-files/streams/"))
        .ok_or("Media path is not allowed")?;
    if id.contains('/') || Uuid::parse_str(id).is_err() {
        return Err("Invalid media identifier");
    }
    Ok(())
}

pub(crate) fn bound_media_range(range: Option<&str>) -> Option<String> {
    let raw = range?.trim();
    if raw.is_empty() {
        return None;
    }
    let spec = raw
        .strip_prefix("bytes=")
        .or_else(|| raw.strip_prefix("BYTES="))
        .map(str::trim);
    let Some(spec) = spec else {
        return Some(raw.to_owned());
    };
    if spec.contains(',') {
        return Some(raw.to_owned());
    }
    let Some((start_str, end_str)) = spec.split_once('-') else {
        return Some(raw.to_owned());
    };
    if start_str.is_empty() || !start_str.bytes().all(|b| b.is_ascii_digit()) {
        return Some(raw.to_owned());
    }
    let Ok(start) = start_str.parse::<u64>() else {
        return Some(raw.to_owned());
    };
    if end_str.is_empty() {
        let end = start.saturating_add(MEDIA_DEFAULT_CHUNK_BYTES - 1);
        return Some(format!("bytes={start}-{end}"));
    }
    if !end_str.bytes().all(|b| b.is_ascii_digit()) {
        return Some(raw.to_owned());
    }
    let Ok(end) = end_str.parse::<u64>() else {
        return Some(raw.to_owned());
    };
    let max_end = start.saturating_add(MEDIA_MAX_RESPONSE_BYTES as u64 - 1);
    if end > max_end {
        return Some(format!("bytes={start}-{max_end}"));
    }
    Some(raw.to_owned())
}

fn has_uri_scheme(raw: &str) -> bool {
    let Some((scheme, _)) = raw.split_once(':') else {
        return false;
    };
    let mut bytes = scheme.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    scheme.len() >= 2
        && first.is_ascii_alphabetic()
        && bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'.' | b'-'))
}

pub(crate) fn validate_local_file_path(raw: &str) -> Result<PathBuf, String> {
    if raw.trim().is_empty() || raw.len() > MAX_LOCAL_FILE_PATH_LEN {
        return Err("无效的本地文件路径".into());
    }
    if raw.chars().any(char::is_control) {
        return Err("文件路径包含非法控制字符".into());
    }
    let candidate = if raw
        .get(..7)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("file://"))
    {
        let parsed = Url::parse(raw).map_err(|_| "无效的文件链接")?;
        if parsed.host_str().is_some()
            || parsed.query().is_some()
            || parsed.fragment().is_some()
        {
            return Err("仅支持本地文件路径".into());
        }
        let path = parsed
            .to_file_path()
            .map_err(|_| "无法解析本地文件路径")?;
        if path.to_string_lossy().chars().any(char::is_control) {
            return Err("文件路径包含非法控制字符".into());
        }
        path
    } else if has_uri_scheme(raw) {
        return Err("仅支持本地文件路径".into());
    } else if raw.starts_with("//") || raw.starts_with("\\\\") {
        return Err("不支持网络路径".into());
    } else {
        PathBuf::from(raw)
    };
    if !candidate.is_absolute() {
        return Err("需要本地绝对路径".into());
    }
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        if let Some(Component::Prefix(prefix)) = candidate.components().next() {
            if matches!(
                prefix.kind(),
                Prefix::UNC(_, _) | Prefix::VerbatimUNC(_, _) | Prefix::DeviceNS(_)
            ) {
                return Err("不支持网络或设备路径".into());
            }
        }
    }
    if candidate
        .components()
        .any(|component| matches!(component, std::path::Component::ParentDir))
    {
        return Err("路径不允许包含上级目录跳转".into());
    }
    let meta = match fs::symlink_metadata(&candidate) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err("文件不存在".into());
        }
        Err(_) => return Err("无法访问目标文件".into()),
    };
    if meta.file_type().is_symlink() {
        return Err("不支持打开符号链接".into());
    }
    if !meta.is_file() {
        return Err("目标不是本地文件".into());
    }
    let canonical = dunce::canonicalize(&candidate).map_err(|_| "无法解析目标文件".to_owned())?;
    let canonical_meta = fs::metadata(&canonical).map_err(|_| "无法访问目标文件".to_owned())?;
    if !canonical_meta.is_file() {
        return Err("目标不是本地文件".into());
    }
    Ok(canonical)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Identity {
    server_pub_key: String,
}
#[derive(Deserialize)]
struct Proof {
    nonce: String,
    signature: String,
}

fn is_older_daemon(version: Option<&str>) -> bool {
    let Some(current) = version.and_then(|v| semver::Version::parse(v).ok()) else {
        return false;
    };
    semver::Version::parse(env!("CARGO_PKG_VERSION"))
        .is_ok_and(|installed| current.cmp_precedence(&installed).is_lt())
}

async fn verify_workspace(client: &Client, port: u16, dir: &Path) -> Result<(), String> {
    let identity: Identity = serde_json::from_slice(
        &fs::read(dir.join("server-identity.json")).map_err(|_| "无法读取工作区身份")?,
    )
    .map_err(|_| "工作区身份无效")?;
    let key = URL_SAFE_NO_PAD
        .decode(identity.server_pub_key)
        .map_err(|_| "工作区公钥无效")?;
    let raw = key
        .strip_prefix(&[
            0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
        ])
        .ok_or("不支持的工作区公钥")?;
    let verifier = VerifyingKey::from_bytes(raw.try_into().map_err(|_| "工作区公钥长度无效")?)
        .map_err(|_| "工作区公钥无效")?;
    let nonce = Uuid::new_v4().to_string();
    let proof: Proof = client
        .get(format!("http://127.0.0.1:{port}/api/pairing/identity"))
        .query(&[("nonce", &nonce)])
        .send()
        .await
        .map_err(|_| "无法连接守护进程，请检查端口")?
        .json()
        .await
        .map_err(|_| "该端口没有返回 ENTRA 工作区身份")?;
    let bytes = URL_SAFE_NO_PAD
        .decode(proof.signature)
        .map_err(|_| "工作区签名无效")?;
    let signature = Signature::from_slice(&bytes).map_err(|_| "工作区签名无效")?;
    if proof.nonce != nonce
        || verifier
            .verify_strict(format!("entra-pair-v1:{nonce}").as_bytes(), &signature)
            .is_err()
    {
        return Err("端口上的服务与所选工作区不匹配".into());
    }
    Ok(())
}

fn workspace_token(
    dir: &Path,
    environment: Result<String, env::VarError>,
) -> Result<String, String> {
    let token = environment
        .or_else(|_| fs::read_to_string(dir.join("local-token")))
        .map_err(|_| "请填写守护进程数据目录中的 local-token")?;
    Ok(token.trim().to_owned())
}

#[derive(Serialize)]
pub struct Reply {
    status: u16,
    body: String,
}

#[tauri::command]
pub fn connection_info(daemon: State<'_, Daemon>) -> (u16, bool) {
    daemon.connection_info()
}

#[tauri::command]
pub async fn connect(
    daemon: State<'_, Daemon>,
    port: u16,
    token: Option<String>,
) -> Result<DaemonStatus, String> {
    daemon.connect(port, token).await
}

#[tauri::command]
pub async fn restart_daemon(daemon: State<'_, Daemon>) -> Result<DaemonStatus, String> {
    daemon.restart_daemon().await
}

#[tauri::command]
pub async fn api_request(
    daemon: State<'_, Daemon>,
    method: String,
    path: String,
    body: Option<Value>,
) -> Result<Reply, String> {
    daemon.api_request(method, path, body).await
}

#[tauri::command]
pub async fn read_clipboard_image<R: tauri::Runtime>(
    window: tauri::Window<R>,
) -> Result<Option<String>, String> {
    #[cfg(target_os = "linux")]
    {
        let (send, result) = oneshot::channel();
        window
            .run_on_main_thread(move || {
                gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD).request_image(
                    move |_, image| {
                        let encoded = image
                            .map(|pixbuf| {
                                let pixels = i64::from(pixbuf.width()) * i64::from(pixbuf.height());
                                if pixels > 32 * 1024 * 1024 {
                                    return Err(
                                        "Clipboard image dimensions are too large".to_owned()
                                    );
                                }
                                let bytes = pixbuf
                                    .save_to_bufferv("png", &[])
                                    .map_err(|error| error.to_string())?;
                                if bytes.len() > MAX_CHAT_ATTACHMENT_BYTES {
                                    return Err("Clipboard image exceeds 4 MB".to_owned());
                                }
                                Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
                            })
                            .transpose();
                        let _ = send.send(encoded);
                    },
                );
            })
            .map_err(|error| error.to_string())?;
        tokio::time::timeout(Duration::from_secs(2), result)
            .await
            .map_err(|_| "Timed out reading the clipboard".to_owned())?
            .map_err(|error| error.to_string())?
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = window;
        Ok(None)
    }
}

#[tauri::command]
pub fn notify_background(event: &str) -> Result<(), String> {
    let message = match event {
        "approval_requested" | "human_interrupt" => "有操作等待确认",
        "run_finished" => "任务已完成",
        "run_failed" => "任务执行失败",
        _ => return Err("Unsupported notification".into()),
    };
    #[cfg(windows)]
    crate::windows_tray::notify(message);
    #[cfg(unix)]
    let _ = message;
    Ok(())
}

#[tauri::command]
pub async fn pick_runner_executable<R: tauri::Runtime>(
    window: tauri::Window<R>,
    title: String,
) -> Result<Option<String>, String> {
    let (selected, choice) = oneshot::channel();
    window
        .dialog()
        .file()
        .set_parent(&window)
        .set_title(title)
        .pick_file(move |path| {
            let _ = selected.send(path);
        });
    runner_selection(choice.await)
}

fn runner_selection(
    choice: Result<Option<FilePath>, oneshot::error::RecvError>,
) -> Result<Option<String>, String> {
    let Some(path) = choice.map_err(|_| "Unable to open the file picker")? else {
        return Ok(None);
    };
    let file = path
        .into_path()
        .map_err(|_| "Select a local executable file")?;
    let path = file
        .into_os_string()
        .into_string()
        .map_err(|_| "The path must be valid Unicode")?;
    Ok(Some(path))
}

#[tauri::command]
pub async fn save_artifact<R: tauri::Runtime>(
    daemon: State<'_, Daemon>,
    window: tauri::Window<R>,
    id: String,
    name: String,
) -> Result<bool, String> {
    let bytes = download_artifact(&daemon, &id).await?;
    let file_name = artifact_file_name(&name);
    let (selected, choice) = oneshot::channel();
    window
        .dialog()
        .file()
        .set_parent(&window)
        .set_file_name(file_name)
        .save_file(move |path| {
            let _ = selected.send(path);
        });
    write_artifact(choice.await, &bytes)
}

async fn download_artifact(daemon: &Daemon, id: &str) -> Result<Vec<u8>, String> {
    let path = if let Some((host, artifact)) = id.split_once('~') {
        if host.len() != 64 || !host.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
            return Err("工作区主机编号无效".into());
        }
        let artifact = Uuid::parse_str(artifact).map_err(|_| "附件编号无效")?;
        format!("/api/workspace/hosts/{host}/artifacts/{artifact}")
    } else {
        let artifact = Uuid::parse_str(id).map_err(|_| "附件编号无效")?;
        format!("/api/artifacts/{artifact}")
    };
    let mut response = daemon
        .workspace_request(Method::GET, &path)?
        .send()
        .await
        .map_err(|_| "守护进程连接中断")?
        .error_for_status()
        .map_err(|_| "无法读取附件")?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "无法读取附件")? {
        if bytes.len() + chunk.len() > MAX_CHAT_ATTACHMENT_BYTES {
            return Err("附件大小超过本机保存限制".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn artifact_file_name(name: &str) -> String {
    let mut file_name: String = name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
        .chars()
        .filter(|ch| !ch.is_control())
        .collect();
    file_name.truncate(file_name.floor_char_boundary(240));
    match file_name.trim() {
        "" | "." | ".." => "entra-attachment".into(),
        value => value.to_owned(),
    }
}

fn write_artifact(
    choice: Result<Option<FilePath>, oneshot::error::RecvError>,
    bytes: &[u8],
) -> Result<bool, String> {
    let Some(path) = choice.map_err(|_| "无法打开保存对话框")? else {
        return Ok(false);
    };
    let path = path.into_path().map_err(|_| "保存位置无效")?;
    let temporary = path.with_file_name(format!(".entra-{}", Uuid::new_v4()));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)
        .map_err(|_| "保存附件失败")?;
    let written = file.write_all(bytes);
    drop(file);
    if written.and_then(|_| fs::rename(&temporary, &path)).is_err() {
        let _ = fs::remove_file(temporary);
        return Err("保存附件失败".into());
    }
    Ok(true)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Cursor {
    last_seq: u64,
    journal_generation: Option<String>,
    last_event_id: Option<String>,
}

#[tauri::command]
pub async fn stream_events(
    daemon: State<'_, Daemon>,
    id: u32,
    cursor: Cursor,
    frames: Channel<String>,
) -> Result<(), String> {
    daemon.stream_events(id, cursor, frames).await
}

#[tauri::command]
pub fn close_stream(daemon: State<'_, Daemon>, id: u32) {
    daemon.close_stream(id);
}

#[tauri::command]
pub fn open_file_with_system<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    path: String,
) -> Result<(), String> {
    if webview.label() != "main" {
        return Err("Main window required".into());
    }
    let canonical = validate_local_file_path(&path)?;
    tauri_plugin_opener::open_path(&canonical, None::<&str>)
        .map_err(|_| "无法使用系统默认应用打开文件".to_owned())
}

#[tauri::command]
pub fn reveal_file_in_manager<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    path: String,
) -> Result<(), String> {
    if webview.label() != "main" {
        return Err("Main window required".into());
    }
    let canonical = validate_local_file_path(&path)?;
    tauri_plugin_opener::reveal_item_in_dir(&canonical)
        .map_err(|_| "无法在文件管理器中定位文件".to_owned())
}

#[cfg(test)]
#[path = "tests/daemon.rs"]
pub(crate) mod tests;

#[cfg(test)]
#[path = "tests/http.rs"]
pub(crate) mod test_http;
