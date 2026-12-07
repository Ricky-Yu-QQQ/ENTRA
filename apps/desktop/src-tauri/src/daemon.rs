use crate::daemon_launch::{self, DaemonLaunch};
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
use tauri_plugin_dialog::DialogExt;
use tokio::sync::oneshot;
use tokio_tungstenite::{connect_async, tungstenite::client::IntoClientRequest};
use uuid::Uuid;

#[derive(Clone, Deserialize, Serialize)]
struct Workspace {
    port: u16,
    // Only supplied by the host launching ENTRA. The renderer cannot choose a token file.
    data_dir: Option<PathBuf>,
}

struct Session {
    workspace: Workspace,
    connected: bool,
    token: Option<String>,
}

pub struct Daemon {
    client: Client,
    config_path: PathBuf,
    launch: Option<DaemonLaunch>,
    connect_lock: tokio::sync::Mutex<()>,
    session: Mutex<Session>,
    stream: Mutex<Option<(u32, oneshot::Sender<()>)>>,
}

impl Daemon {
    pub(crate) fn new(
        config_dir: PathBuf,
        launch: Option<DaemonLaunch>,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        let config_path = config_dir.join("workspace.json");
        let saved = fs::read(&config_path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok());
        let mut workspace = saved.unwrap_or(Workspace {
            port: 3192,
            data_dir: None,
        });
        if let Ok(value) = env::var("ENTRA_DESKTOP_PORT") {
            let port = value.parse::<u16>()?;
            if port == 0 {
                return Err("ENTRA_DESKTOP_PORT must be positive".into());
            }
            if workspace.port != port {
                workspace.data_dir = None;
            }
            workspace.port = port;
        }
        if let Some(dir) = env::var_os("ENTRA_DATA_DIR") {
            workspace.data_dir = Some(PathBuf::from(dir));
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
            connect_lock: tokio::sync::Mutex::new(()),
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

fn workspace_token(dir: &Path) -> Result<String, String> {
    let token = env::var("ENTRA_LOCAL_TOKEN")
        .or_else(|_| fs::read_to_string(dir.join("local-token")))
        .map_err(|_| "请填写守护进程数据目录中的 local-token")?;
    Ok(token.trim().to_owned())
}

#[tauri::command]
pub fn connection_info(daemon: State<'_, Daemon>) -> (u16, bool) {
    let session = daemon.session.lock().unwrap();
    (
        session.workspace.port,
        session.workspace.data_dir.is_some() || session.connected,
    )
}

#[tauri::command]
pub async fn connect(
    daemon: State<'_, Daemon>,
    port: u16,
    token: Option<String>,
) -> Result<(), String> {
    if port == 0 {
        return Err("端口无效".into());
    }
    let _connecting = daemon.connect_lock.lock().await;
    let (mut workspace, existing_token) = {
        let session = daemon.session.lock().unwrap();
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
        if let Some(launch) = daemon.launch.as_ref().filter(|_| {
            same_port && (workspace.data_dir.is_some() || !daemon.config_path.is_file())
        }) {
            let default = launch.default_workspace();
            if workspace.data_dir.is_none() && default.join("server-identity.json").is_file() {
                workspace.data_dir = Some(default.clone());
            }
            if daemon_launch::health(&daemon.client, port)
                .await
                .is_err_and(|error| error.is_connect())
            {
                let dir = workspace.data_dir.get_or_insert(default);
                launch.start(&daemon.client, port, dir).await?;
            }
        }
        if let Some(dir) = workspace.data_dir.as_mut() {
            *dir = fs::canonicalize(&*dir).map_err(|_| "无法打开工作区目录")?;
            verify_workspace(&daemon.client, port, dir).await?;
        }
    }
    let url = format!("http://127.0.0.1:{port}/api/agents");
    let probe = |credential: Option<&str>| {
        let request = daemon.client.get(&url);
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
            Some(dir) => workspace_token(dir)?,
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
    fs::create_dir_all(daemon.config_path.parent().unwrap()).map_err(|_| "无法保存工作区设置")?;
    let temp = daemon
        .config_path
        .with_extension(format!("{}.tmp", Uuid::new_v4()));
    fs::write(&temp, serde_json::to_vec(&workspace).unwrap())
        .and_then(|_| fs::rename(&temp, &daemon.config_path))
        .map_err(|_| "无法保存工作区设置")?;
    daemon.stream.lock().unwrap().take();
    *daemon.session.lock().unwrap() = Session {
        workspace,
        connected: true,
        token: secret,
    };
    Ok(())
}

#[derive(Serialize)]
pub struct Reply {
    status: u16,
    body: String,
}

#[tauri::command]
pub async fn api_request(
    daemon: State<'_, Daemon>,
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
    let mut request = daemon.workspace_request(verb, &path)?;
    if let Some(value) = body {
        request = request.json(&value);
    }
    let response = request.send().await.map_err(|_| "守护进程连接中断")?;
    Ok(Reply {
        status: response.status().as_u16(),
        body: response.text().await.map_err(|_| "读取响应失败")?,
    })
}

#[tauri::command]
pub async fn pick_runner_executable(
    window: tauri::Window,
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
    let Some(path) = choice.await.map_err(|_| "Unable to open the file picker")? else {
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
pub async fn save_artifact(
    daemon: State<'_, Daemon>,
    window: tauri::Window,
    id: String,
    name: String,
) -> Result<bool, String> {
    const MAX_ARTIFACT_BYTES: usize = 1024 * 1024;
    let path = if let Some((host, artifact)) = id.split_once('~') {
        if host.len() != 64 || !host.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
            return Err("工作区主机编号无效".into());
        }
        let artifact = Uuid::parse_str(artifact).map_err(|_| "附件编号无效")?;
        format!("/api/workspace/hosts/{host}/artifacts/{artifact}")
    } else {
        let artifact = Uuid::parse_str(&id).map_err(|_| "附件编号无效")?;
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
        if bytes.len() + chunk.len() > MAX_ARTIFACT_BYTES {
            return Err("附件大小超过本机保存限制".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    let mut file_name: String = name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
        .chars()
        .filter(|ch| !ch.is_control())
        .collect();
    file_name.truncate(file_name.floor_char_boundary(240));
    let (selected, choice) = oneshot::channel();
    window
        .dialog()
        .file()
        .set_parent(&window)
        .set_file_name(match file_name.trim() {
            "" | "." | ".." => "entra-attachment",
            value => value,
        })
        .save_file(move |path| {
            let _ = selected.send(path);
        });
    let Some(path) = choice.await.map_err(|_| "无法打开保存对话框")? else {
        return Ok(false);
    };
    let path = path.into_path().map_err(|_| "保存位置无效")?;
    let temporary = path.with_file_name(format!(".entra-{}", Uuid::new_v4()));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)
        .map_err(|_| "保存附件失败")?;
    let written = file.write_all(&bytes);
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
    let (port, token) = daemon.credentials()?;
    let mut url = Url::parse(&format!("ws://127.0.0.1:{port}/ws")).unwrap();
    {
        let mut query = url.query_pairs_mut();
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
    *daemon.stream.lock().unwrap() = Some((id, end));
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

#[tauri::command]
pub fn close_stream(daemon: State<'_, Daemon>, id: u32) {
    let mut stream = daemon.stream.lock().unwrap();
    if stream.as_ref().is_some_and(|current| current.0 == id) {
        stream.take();
    }
}
