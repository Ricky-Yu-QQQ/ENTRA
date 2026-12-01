use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use ed25519_dalek::{Signature, VerifyingKey};
use futures_util::StreamExt;
use reqwest::{Client, Method, Url};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    env, fs,
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};
use tauri::{ipc::Channel, State};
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
    token: Option<String>,
}

pub struct Daemon {
    client: Client,
    config_path: PathBuf,
    session: Mutex<Session>,
    stream: Mutex<Option<(u32, oneshot::Sender<()>)>>,
}

impl Daemon {
    pub fn new(config_dir: PathBuf) -> Result<Self, Box<dyn std::error::Error>> {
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
            workspace.data_dir = Some(fs::canonicalize(dir)?);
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
            session: Mutex::new(Session {
                workspace,
                token: None,
            }),
            stream: Mutex::new(None),
        })
    }
    fn credentials(&self) -> Result<(u16, String), String> {
        let session = self.session.lock().unwrap();
        let token = session
            .token
            .clone()
            .ok_or("Connect to the local workspace first")?;
        Ok((session.workspace.port, token))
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

async fn workspace_token(client: &Client, port: u16, dir: &Path) -> Result<String, String> {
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
        session.workspace.data_dir.is_some() || session.token.is_some(),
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
    let secret = match token {
        Some(value) if !value.is_empty() && value.len() <= 4096 => value,
        Some(_) => return Err("访问令牌无效".into()),
        None => match workspace.data_dir.as_ref() {
            Some(dir) => workspace_token(&daemon.client, port, dir).await?,
            None if same_port => existing_token.ok_or("A local access token is required")?,
            None => return Err("更改端口时需要重新提供令牌".into()),
        },
    };
    let status = daemon
        .client
        .get(format!("http://127.0.0.1:{port}/api/agents"))
        .bearer_auth(&secret)
        .send()
        .await
        .map_err(|_| "无法连接 ENTRA 守护进程，请检查端口")?;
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
        token: Some(secret),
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
    let (port, token) = daemon.credentials()?;
    let mut request = daemon
        .client
        .request(verb, format!("http://127.0.0.1:{port}{path}"))
        .bearer_auth(token);
    if let Some(value) = body {
        request = request.json(&value);
    }
    let response = request.send().await.map_err(|_| "守护进程连接中断")?;
    Ok(Reply {
        status: response.status().as_u16(),
        body: response.text().await.map_err(|_| "读取响应失败")?,
    })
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
    request.headers_mut().insert(
        "Authorization",
        format!("Bearer {token}")
            .parse()
            .map_err(|_| "令牌格式无效")?,
    );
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
