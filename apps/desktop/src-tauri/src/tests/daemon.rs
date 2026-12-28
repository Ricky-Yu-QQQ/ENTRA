use super::test_http::{HttpReply, Loopback, Request};
use super::*;
use ed25519_dalek::{Signer, SigningKey};
use futures_util::SinkExt;
use serde_json::json;
use std::{io, sync::Arc};
use tauri::ipc::InvokeResponseBody;
use tokio::{net::TcpListener, sync::mpsc, time::timeout};
use tokio_tungstenite::{accept_hdr_async, tungstenite::Message};

const PUBLIC_KEY_HEADER: [u8; 12] = [
    0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
];
const TEST_KEY: [u8; 32] = [11; 32];
const WAIT: Duration = Duration::from_secs(5);

fn daemon(config: &Path, port: u16, data: Option<PathBuf>) -> Daemon {
    Daemon::with_environment(config.to_owned(), None, Some(&port.to_string()), data).unwrap()
}

fn error<T>(result: Result<T, String>) -> String {
    result.err().expect("expected a native command error")
}

async fn unused_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .await
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

fn write_identity(dir: &Path, key: &[u8]) {
    let identity = json!({"serverPubKey": URL_SAFE_NO_PAD.encode(key)});
    fs::write(dir.join("server-identity.json"), identity.to_string()).unwrap();
}

fn identity(key: SigningKey) -> Vec<u8> {
    [PUBLIC_KEY_HEADER.as_slice(), key.verifying_key().as_bytes()].concat()
}

fn proof(request: &Request, key: &[u8; 32]) -> Value {
    let (path, nonce) = request.path.split_once("?nonce=").unwrap();
    assert_eq!(path, "/api/pairing/identity");
    assert!(Uuid::parse_str(nonce).is_ok());
    let signature = SigningKey::from_bytes(key).sign(format!("entra-pair-v1:{nonce}").as_bytes());
    json!({"nonce": nonce, "signature": URL_SAFE_NO_PAD.encode(signature.to_bytes())})
}

#[tokio::test]
async fn preview_connection_does_not_replace_installed_workspace() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().to_owned();
    let installed = root.join("workspace.json");
    let original = json!({"port": 3192, "data_dir": root.join("regular")}).to_string();
    fs::write(&installed, &original).unwrap();
    let server = Loopback::serve(|_| HttpReply::json(200, json!({"agents": []}))).await;
    let preview = Daemon::connection_config(root.clone(), true, Some(&server.port.to_string()));
    let client = daemon(&preview, server.port, None);
    client.connect(server.port, None).await.unwrap();
    assert!(preview.join("workspace.json").is_file());
    assert_eq!(fs::read_to_string(installed).unwrap(), original);
    let config = Daemon::connection_config(root.clone(), false, None);
    let reopened = Daemon::with_environment(config, None, None, None).unwrap();
    assert_eq!(reopened.connection_info(), (3192, true));
    let defaults = Daemon::connection_config(root.clone(), true, None);
    assert_eq!(defaults, root.join("development/3192"));
    assert_eq!(
        defaults,
        Daemon::connection_config(root.clone(), true, Some("3192"))
    );
    let other = Daemon::connection_config(root.clone(), true, Some("3299"));
    assert_eq!(other, root.join("development/3299"));
    assert_eq!(
        Daemon::connection_config(root, false, Some("3299")),
        temp.path()
    );
}

#[test]
fn loads_workspace_configuration_and_applies_host_overrides() {
    let temp = tempfile::tempdir().unwrap();
    let config = temp.path().join("workspace.json");
    let build = |port, data| Daemon::with_environment(temp.path().into(), None, port, data);
    assert_eq!(build(None, None).unwrap().connection_info(), (3192, false));
    fs::write(&config, "invalid settings").unwrap();
    assert_eq!(build(None, None).unwrap().connection_info(), (3192, false));
    let data = temp.path().join("workspace");
    fs::write(
        &config,
        json!({"port": 49123, "data_dir": data}).to_string(),
    )
    .unwrap();
    assert_eq!(build(None, None).unwrap().connection_info(), (49123, true));
    assert_eq!(
        build(Some("49123"), None).unwrap().connection_info(),
        (49123, true)
    );
    assert_eq!(
        build(Some("49124"), None).unwrap().connection_info(),
        (49124, false)
    );
    assert_eq!(
        build(Some("49124"), Some(data)).unwrap().connection_info(),
        (49124, true)
    );
    assert!(build(Some("0"), None).is_err());
    assert!(build(Some("65536"), None).is_err());
}

#[tokio::test]
async fn verifies_the_workspace_before_using_its_local_token() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path().join("workspace");
    fs::create_dir(&dir).unwrap();
    write_identity(&dir, &identity(SigningKey::from_bytes(&TEST_KEY)));
    fs::write(dir.join("local-token"), "local-fixture-token\n").unwrap();
    let (calls, mut requests) = mpsc::unbounded_channel();
    let server = Loopback::serve(move |request| {
        calls
            .send((request.path.clone(), request.authorization.clone()))
            .unwrap();
        if request.path.starts_with("/api/pairing/identity?") {
            return HttpReply::json(200, proof(&request, &TEST_KEY));
        }
        match (request.path.as_str(), request.authorization.as_deref()) {
            ("/api/agents", None) => HttpReply::raw(401, ""),
            ("/api/agents", Some("Bearer local-fixture-token")) => {
                HttpReply::json(200, json!({"agents": []}))
            }
            ("/health", None) => HttpReply::json(200, json!({"version":"13.6.0-fixture"})),
            _ => panic!("unexpected request to {}", request.path),
        }
    })
    .await;
    let config = temp.path().join("config");
    let daemon = daemon(&config, server.port, Some(dir.clone()));
    let status = daemon.connect(server.port, None).await.unwrap();
    assert_eq!(status.version.as_deref(), Some("13.6.0-fixture"));
    assert!(!status.can_restart);
    assert!(requests
        .try_recv()
        .unwrap()
        .0
        .starts_with("/api/pairing/identity?"));
    assert_eq!(requests.try_recv().unwrap(), ("/api/agents".into(), None));
    assert_eq!(
        requests.try_recv().unwrap(),
        (
            "/api/agents".into(),
            Some("Bearer local-fixture-token".into())
        )
    );
    assert_eq!(requests.try_recv().unwrap(), ("/health".into(), None));
    let saved = fs::read_to_string(config.join("workspace.json")).unwrap();
    assert!(!saved.contains("local-fixture-token"));
    assert_eq!(
        serde_json::from_str::<Workspace>(&saved).unwrap().data_dir,
        Some(fs::canonicalize(&dir).unwrap())
    );

    write_identity(&dir, &identity(SigningKey::from_bytes(&[99; 32])));
    assert_eq!(
        error(daemon.connect(server.port, None).await),
        "端口上的服务与所选工作区不匹配"
    );
    assert!(requests
        .try_recv()
        .unwrap()
        .0
        .starts_with("/api/pairing/identity?"));
    assert!(requests.try_recv().is_err());
    fs::remove_file(dir.join("server-identity.json")).unwrap();
    assert_eq!(
        error(daemon.connect(server.port, None).await),
        "无法读取工作区身份"
    );
    fs::remove_dir_all(&dir).unwrap();
    assert_eq!(
        error(daemon.connect(server.port, None).await),
        "无法打开工作区目录"
    );
}

#[tokio::test]
async fn rejects_malformed_identity_and_challenge_responses() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let fixture = daemon(dir, 1, None);
    let verify = |port| verify_workspace(&fixture.client, port, dir);
    fs::write(dir.join("server-identity.json"), "{").unwrap();
    assert_eq!(error(verify(1).await), "工作区身份无效");
    fs::write(dir.join("server-identity.json"), r#"{"serverPubKey":"$"}"#).unwrap();
    assert_eq!(error(verify(1).await), "工作区公钥无效");
    write_identity(dir, &[1; 44]);
    assert_eq!(error(verify(1).await), "不支持的工作区公钥");
    write_identity(dir, &PUBLIC_KEY_HEADER);
    assert_eq!(error(verify(1).await), "工作区公钥长度无效");
    let invalid_key = (0..=255)
        .map(|value| [value; 32])
        .find(|key| VerifyingKey::from_bytes(key).is_err())
        .unwrap();
    write_identity(dir, &[PUBLIC_KEY_HEADER.as_slice(), &invalid_key].concat());
    assert_eq!(error(verify(1).await), "工作区公钥无效");
    write_identity(dir, &identity(SigningKey::from_bytes(&TEST_KEY)));
    assert_eq!(
        error(verify(unused_port().await).await),
        "无法连接守护进程，请检查端口"
    );

    for (response, expected) in [
        (None, "该端口没有返回 ENTRA 工作区身份"),
        (Some("$"), "工作区签名无效"),
        (Some("AA"), "工作区签名无效"),
        (Some("replay"), "端口上的服务与所选工作区不匹配"),
    ] {
        let server = Loopback::serve(move |request| {
            let mut value = proof(&request, &TEST_KEY);
            match response {
                None => return HttpReply::raw(200, "not JSON"),
                Some("replay") => value["nonce"] = json!("earlier-challenge"),
                Some(signature) => value["signature"] = json!(signature),
            }
            HttpReply::json(200, value)
        })
        .await;
        assert_eq!(error(verify(server.port).await), expected);
    }
}

#[tokio::test]
async fn reconnects_with_a_session_token_and_never_sends_it_to_another_port() {
    let temp = tempfile::tempdir().unwrap();
    let auth_server = || {
        Loopback::serve(
            |request| match (request.path.as_str(), request.authorization.as_deref()) {
                ("/api/agents", Some("Bearer explicit-fixture-token")) => {
                    HttpReply::json(200, json!({"agents":[]}))
                }
                ("/api/agents", _) => HttpReply::raw(401, ""),
                ("/health", None) => HttpReply::raw(503, ""),
                _ => panic!("unexpected request"),
            },
        )
    };
    let first = auth_server().await;
    let second = Loopback::serve(|request| {
        assert!(request.authorization.is_none());
        HttpReply::raw(401, "")
    })
    .await;
    let daemon = daemon(temp.path(), first.port, None);
    assert_eq!(error(daemon.connect(0, None).await), "端口无效");
    for invalid in [String::new(), "x".repeat(4097)] {
        assert_eq!(
            error(daemon.connect(first.port, Some(invalid)).await),
            "访问令牌无效"
        );
    }
    assert_eq!(
        error(daemon.connect(first.port, None).await),
        "该工作区需要访问令牌"
    );
    assert_eq!(
        error(
            daemon
                .connect(first.port, Some("wrong-fixture-token".into()))
                .await
        ),
        "守护进程拒绝连接，请检查端口和访问令牌"
    );
    let status = daemon
        .connect(first.port, Some("explicit-fixture-token".into()))
        .await
        .unwrap();
    assert!(status.version.is_none());
    assert_eq!(daemon.connection_info(), (first.port, true));
    let (end, mut closed) = oneshot::channel();
    *daemon.stream.lock().unwrap() = Some((42, end));
    daemon.connect(first.port, None).await.unwrap();
    assert!(closed.try_recv().is_err());
    assert_eq!(
        error(daemon.connect(second.port, None).await),
        "该工作区需要访问令牌"
    );
    assert_eq!(
        daemon.credentials().unwrap(),
        (first.port, Some("explicit-fixture-token".into()))
    );
    assert!(!fs::read_to_string(temp.path().join("workspace.json"))
        .unwrap()
        .contains("explicit-fixture-token"));
}

#[tokio::test]
async fn leaves_connection_unchanged_for_invalid_or_unwritable_workspaces() {
    let temp = tempfile::tempdir().unwrap();
    let fixture = daemon(temp.path(), 1, None);
    for (body, expected) in [
        ("bad", "该端口未返回 ENTRA 数据"),
        ("{}", "该服务不是 ENTRA 守护进程"),
    ] {
        let server = Loopback::serve(move |_| HttpReply::raw(200, body)).await;
        assert_eq!(error(fixture.connect(server.port, None).await), expected);
    }
    assert_eq!(
        error(fixture.connect(unused_port().await, None).await),
        "无法连接 ENTRA 守护进程，请检查端口"
    );
    let server = Loopback::serve(|_| HttpReply::json(200, json!({"agents": []}))).await;
    let config = temp.path().join("file-as-config-root");
    fs::write(&config, "fixture").unwrap();
    assert_eq!(
        error(
            daemon(&config, server.port, None)
                .connect(server.port, None)
                .await
        ),
        "无法保存工作区设置"
    );
    fs::create_dir(temp.path().join("workspace.json")).unwrap();
    assert_eq!(
        error(fixture.connect(server.port, None).await),
        "无法保存工作区设置"
    );
    assert_eq!(fixture.connection_info(), (1, false));
    assert_eq!(
        error(fixture.credentials()),
        "Connect to the local workspace first"
    );
}

#[tokio::test]
async fn carries_methods_bodies_and_auth_to_the_loopback_api_without_redirects() {
    let temp = tempfile::tempdir().unwrap();
    let server = Loopback::serve(|request| {
        assert_eq!(
            request.authorization.as_deref(),
            Some("Bearer api-fixture-token")
        );
        match request.path.as_str() {
            "/api/resource?cursor=6" => HttpReply::json(
                200,
                json!({"method": request.method, "body": String::from_utf8(request.body).unwrap()}),
            ),
            "/api/workspace/hosts/test/relay" => {
                HttpReply::json(503, json!({"message":"The host did not respond"}))
            }
            "/api/redirect" => HttpReply {
                extra_headers: "Location: /api/refused\r\n",
                ..HttpReply::raw(302, "redirect")
            },
            "/api/short" => HttpReply {
                advertised_length: Some(10),
                ..HttpReply::raw(200, "hi")
            },
            path => panic!("unexpected request to {path}"),
        }
    })
    .await;
    let daemon = daemon(temp.path(), server.port, None);
    let request =
        |method: &str, path: &str, body| daemon.api_request(method.into(), path.into(), body);
    for path in [
        "/health",
        "/api/../health",
        "/api/agents#fragment",
        "/api/back\\slash",
    ] {
        assert_eq!(
            error(request("GET", path, None).await),
            "无效的 ENTRA API 路径"
        );
    }
    assert_eq!(
        error(request("PUT", "/api/resource", None).await),
        "不支持的请求方法"
    );
    assert_eq!(
        error(request("GET", "/api/resource", None).await),
        "Connect to the local workspace first"
    );
    {
        let mut session = daemon.session.lock().unwrap();
        session.connected = true;
        session.token = Some("api-fixture-token".into());
    }
    for method in ["GET", "POST", "PATCH", "DELETE"] {
        let body = (method != "GET").then(|| json!({"enabled": true}));
        let reply = request(method, "/api/resource?cursor=6", body.clone())
            .await
            .unwrap();
        let payload: Value = serde_json::from_str(&reply.body).unwrap();
        assert_eq!(payload["method"], method);
        assert_eq!(
            payload["body"],
            body.map(|value| value.to_string()).unwrap_or_default()
        );
        assert_eq!(reply.status, 200);
    }
    assert_eq!(
        request("GET", "/api/redirect", None).await.unwrap().status,
        302
    );
    assert_eq!(
        error(request("GET", "/api/short", None).await),
        "读取响应失败"
    );
    let remote = request("POST", "/api/workspace/hosts/test/relay", None)
        .await
        .unwrap();
    assert_eq!(remote.status, 503);
    assert!(remote.body.contains("The host did not respond"));
    assert_eq!(
        request("GET", "/api/resource?cursor=6", None)
            .await
            .unwrap()
            .status,
        200
    );
    drop(server);
    assert_eq!(
        error(request("GET", "/api/resource", None).await),
        "守护进程连接中断"
    );
}

fn cursor() -> Cursor {
    serde_json::from_value(
        json!({"lastSeq": 52, "journalGeneration": "new/epoch", "lastEventId": "event + 52"}),
    )
    .unwrap()
}

fn frames(sender: mpsc::UnboundedSender<String>) -> Channel<String> {
    Channel::new(move |body| {
        let InvokeResponseBody::Json(body) = body else {
            panic!("event must use JSON");
        };
        sender
            .send(serde_json::from_str(&body).unwrap())
            .map_err(io::Error::other)?;
        Ok(())
    })
}

#[tokio::test]
async fn streams_text_frames_with_a_cursor_and_only_closes_the_active_stream() {
    let temp = tempfile::tempdir().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let daemon = Arc::new(daemon(
        temp.path(),
        listener.local_addr().unwrap().port(),
        None,
    ));
    let (sender, mut incoming) = mpsc::unbounded_channel();
    assert_eq!(
        error(
            daemon
                .stream_events(2, cursor(), frames(sender.clone()))
                .await
        ),
        "Connect to the local workspace first"
    );
    {
        let mut session = daemon.session.lock().unwrap();
        session.connected = true;
        session.token = Some("invalid\nheader".into());
    }
    assert_eq!(
        error(
            daemon
                .stream_events(2, cursor(), frames(sender.clone()))
                .await
        ),
        "令牌格式无效"
    );
    daemon.session.lock().unwrap().token = Some("stream-fixture-token".into());
    let server = tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let mut socket = accept_hdr_async(
            socket,
            |request: &tokio_tungstenite::tungstenite::handshake::server::Request, response| {
                assert_eq!(request.uri().path(), "/ws");
                let query = Url::parse(&format!("ws://localhost{}", request.uri())).unwrap();
                let pairs: Vec<_> = query.query_pairs().into_owned().collect();
                assert_eq!(
                    pairs,
                    vec![
                        ("compact".into(), "1".into()),
                        ("lastSeq".into(), "52".into()),
                        ("journalGeneration".into(), "new/epoch".into()),
                        ("lastEventId".into(), "event + 52".into())
                    ]
                );
                assert_eq!(
                    request.headers().get("Authorization").unwrap(),
                    "Bearer stream-fixture-token"
                );
                Ok(response)
            },
        )
        .await
        .unwrap();
        socket.send(Message::Binary(vec![1].into())).await.unwrap();
        socket.send(Message::Text("first".into())).await.unwrap();
        socket.next().await
    });
    let running = daemon.clone();
    let pump =
        tokio::spawn(async move { running.stream_events(2, cursor(), frames(sender)).await });
    assert_eq!(
        timeout(WAIT, incoming.recv()).await.unwrap().as_deref(),
        Some("first")
    );
    daemon.close_stream(9);
    assert!(!pump.is_finished());
    daemon.close_stream(2);
    timeout(WAIT, pump).await.unwrap().unwrap().unwrap();
    daemon.close_stream(2);
    timeout(WAIT, server).await.unwrap().unwrap();
}

#[tokio::test]
async fn reports_connection_and_protocol_failures_and_honors_socket_close() {
    let temp = tempfile::tempdir().unwrap();
    let port = unused_port().await;
    let daemon = daemon(temp.path(), port, None);
    daemon.session.lock().unwrap().connected = true;
    let blank_cursor = || Cursor {
        last_seq: 0,
        journal_generation: None,
        last_event_id: None,
    };
    let (sender, _incoming) = mpsc::unbounded_channel();
    assert_eq!(
        error(
            daemon
                .stream_events(1, blank_cursor(), frames(sender.clone()))
                .await
        ),
        "事件流连接失败"
    );
    daemon.session.lock().unwrap().token = Some("bad\ntoken".into());
    assert_eq!(
        error(
            daemon
                .stream_events(1, blank_cursor(), frames(sender.clone()))
                .await
        ),
        "令牌格式无效"
    );
    daemon.session.lock().unwrap().token = None;

    for behavior in ["close", "abort", "receiver-gone"] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        daemon.session.lock().unwrap().workspace.port = listener.local_addr().unwrap().port();
        let serve = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(socket).await.unwrap();
            match behavior {
                "close" => socket.close(None).await.unwrap(),
                "receiver-gone" => socket
                    .send(Message::Text("discarded".into()))
                    .await
                    .unwrap(),
                _ => {}
            }
        });
        let handler = Channel::new(|_| Err(io::Error::other("test receiver dropped").into()));
        let result = timeout(WAIT, daemon.stream_events(1, blank_cursor(), handler))
            .await
            .unwrap();
        if behavior == "abort" {
            assert_eq!(error(result), "事件流已断开");
        } else {
            result.unwrap();
        }
        serve.await.unwrap();
    }
}

#[tokio::test]
async fn checks_attachment_identifiers_and_download_limits() {
    let temp = tempfile::tempdir().unwrap();
    let id = Uuid::new_v4();
    let host = "a".repeat(64);
    let remote_id = format!("{host}~{id}");
    let remote_path = format!("/api/workspace/hosts/{host}/artifacts/{id}");
    let local_path = format!("/api/artifacts/{id}");
    let oversized = Uuid::new_v4();
    let short = Uuid::new_v4();
    let server = Loopback::serve(move |request| {
        if request.path == remote_path || request.path == local_path {
            HttpReply::raw(200, "attachment")
        } else if request.path.ends_with(&oversized.to_string()) {
            HttpReply::raw(200, vec![0; MAX_CHAT_ATTACHMENT_BYTES + 1])
        } else if request.path.ends_with(&short.to_string()) {
            HttpReply {
                advertised_length: Some(10),
                ..HttpReply::raw(200, "hi")
            }
        } else {
            HttpReply::raw(404, "")
        }
    })
    .await;
    let daemon = daemon(temp.path(), server.port, None);
    daemon.session.lock().unwrap().connected = true;
    for (invalid, expected) in [
        (format!("short~{id}"), "工作区主机编号无效"),
        (format!("{}~{id}", "G".repeat(64)), "工作区主机编号无效"),
        (format!("{host}~bad"), "附件编号无效"),
        ("bad".into(), "附件编号无效"),
    ] {
        assert_eq!(error(download_artifact(&daemon, &invalid).await), expected);
    }
    assert_eq!(
        download_artifact(&daemon, &id.to_string()).await.unwrap(),
        b"attachment"
    );
    assert_eq!(
        download_artifact(&daemon, &remote_id).await.unwrap(),
        b"attachment"
    );
    assert_eq!(
        error(download_artifact(&daemon, &oversized.to_string()).await),
        "附件大小超过本机保存限制"
    );
    assert_eq!(
        error(download_artifact(&daemon, &short.to_string()).await),
        "无法读取附件"
    );
    assert_eq!(
        error(download_artifact(&daemon, &Uuid::new_v4().to_string()).await),
        "无法读取附件"
    );
    drop(server);
    assert_eq!(
        error(download_artifact(&daemon, &id.to_string()).await),
        "守护进程连接中断"
    );
}

#[tokio::test]
async fn handles_native_panel_results_and_writes_files_atomically() {
    let temp = tempfile::tempdir().unwrap();
    let file = temp.path().join("attachment.txt");
    let web = FilePath::Url(Url::parse("https://example.invalid/attachment").unwrap());
    let dropped_panel = || async {
        let (sender, receiver) = oneshot::channel();
        drop(sender);
        receiver.await
    };
    assert_eq!(runner_selection(Ok(None)).unwrap(), None);
    assert_eq!(
        error(runner_selection(dropped_panel().await)),
        "Unable to open the file picker"
    );
    assert_eq!(
        error(runner_selection(Ok(Some(web.clone())))),
        "Select a local executable file"
    );
    assert_eq!(
        runner_selection(Ok(Some(FilePath::Path(file.clone()))))
            .unwrap()
            .as_deref(),
        file.to_str()
    );
    #[cfg(unix)]
    {
        use std::{ffi::OsString, os::unix::ffi::OsStringExt};
        let path = FilePath::Path(OsString::from_vec(vec![0xff]).into());
        assert_eq!(
            error(runner_selection(Ok(Some(path)))),
            "The path must be valid Unicode"
        );
    }
    assert_eq!(
        artifact_file_name("../dir\\bad\u{0000}name.txt"),
        "badname.txt"
    );
    for name in ["", " . ", "..", "dir/"] {
        assert_eq!(artifact_file_name(name), "entra-attachment");
    }
    assert_eq!(
        artifact_file_name(&format!("a{}", "雪".repeat(80))).len(),
        238
    );
    assert!(!write_artifact(Ok(None), b"data").unwrap());
    assert_eq!(
        error(write_artifact(dropped_panel().await, b"data")),
        "无法打开保存对话框"
    );
    assert_eq!(
        error(write_artifact(Ok(Some(web)), b"data")),
        "保存位置无效"
    );
    fs::write(&file, "old").unwrap();
    assert!(write_artifact(Ok(Some(FilePath::Path(file.clone()))), b"new").unwrap());
    assert_eq!(fs::read(&file).unwrap(), b"new");
    assert_eq!(
        error(write_artifact(
            Ok(Some(FilePath::Path(temp.path().join("missing/file")))),
            b"data"
        )),
        "保存附件失败"
    );
    let directory = temp.path().join("cannot-replace-directory");
    fs::create_dir(&directory).unwrap();
    assert_eq!(
        error(write_artifact(
            Ok(Some(FilePath::Path(directory.clone()))),
            b"data"
        )),
        "保存附件失败"
    );
    assert!(directory.is_dir());
    assert_eq!(fs::read_dir(temp.path()).unwrap().count(), 2);
}

#[tokio::test]
async fn blocks_connection_and_restart_while_exiting_then_allows_retry() {
    let temp = tempfile::tempdir().unwrap();
    let server = Loopback::serve(|request| match request.path.as_str() {
        "/api/agents" => HttpReply::json(200, json!({"agents": []})),
        "/health" => HttpReply::raw(200, "old health surface"),
        _ => panic!("unexpected request"),
    })
    .await;
    let daemon = daemon(temp.path(), server.port, None);
    assert_eq!(error(daemon.restart_daemon().await), "请先连接本地工作区");
    daemon.prepare_exit().await.unwrap();
    assert_eq!(error(daemon.prepare_exit().await), "ENTRA 正在退出或更新");
    assert_eq!(
        error(daemon.connect(server.port, None).await),
        "ENTRA 正在退出或更新"
    );
    assert_eq!(error(daemon.restart_daemon().await), "ENTRA 正在退出或更新");
    daemon.recover_after_update_failure().await.unwrap();
    assert!(daemon
        .connect(server.port, None)
        .await
        .unwrap()
        .version
        .is_none());
    assert_eq!(error(daemon.restart_daemon().await), "缺少工作区目录");
    daemon.session.lock().unwrap().workspace.data_dir = Some(temp.path().into());
    assert_eq!(
        error(daemon.restart_daemon().await),
        "当前端口没有需要替换的内置守护进程"
    );
    daemon.prepare_exit().await.unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn starts_bundled_workspace_refuses_busy_exit_and_recovers_after_update_failure() {
    use crate::daemon_launch::mock_daemon::Fixture;
    let temp = tempfile::tempdir().unwrap();
    let bundled = Fixture::new(temp.path());
    let port = unused_port().await;
    bundled.configure(json!({"busy": true, "version": "1.2.0-fixture"}));
    let daemon = Daemon::with_environment(
        temp.path().join("config"),
        Some(bundled.launch()),
        Some(&port.to_string()),
        None,
    )
    .unwrap();
    assert_eq!(
        daemon.connect(port, None).await.unwrap().version.as_deref(),
        Some("1.2.0-fixture")
    );
    assert_eq!(error(daemon.prepare_exit().await), DAEMON_BUSY);
    assert!(!daemon.lifecycle.lock().await.exiting);
    let workspace = daemon.session.lock().unwrap().workspace.clone();
    {
        let mut lifecycle = daemon.lifecycle.lock().await;
        assert_eq!(
            error(daemon.start(&mut lifecycle, &workspace).await),
            "桌面已启动一个工作区守护进程"
        );
    }
    bundled.configure(json!({"version": "1.2.1-fixture"}));
    daemon.prepare_exit().await.unwrap();
    assert!(!bundled.workspace.join(".daemon.lock").exists());
    assert!(daemon.lifecycle.lock().await.exiting);
    daemon.recover_after_update_failure().await.unwrap();
    assert_eq!(
        daemon.daemon_status(port, None).await.version.as_deref(),
        Some("1.2.1-fixture")
    );
    assert!(!daemon.lifecycle.lock().await.exiting);
    daemon.prepare_exit().await.unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn preserves_a_busy_legacy_daemon_and_replaces_it_only_after_activity_stops() {
    use crate::daemon_launch::mock_daemon::Fixture;
    let temp = tempfile::tempdir().unwrap();
    let legacy = Fixture::new(temp.path());
    let port = unused_port().await;
    legacy.configure(json!({"tasks": {"tasks": [{"status": "WAITING_APPROVAL"}]}}));
    let child = legacy.start_legacy(port).await;
    let daemon = Daemon::with_environment(
        temp.path().join("config"),
        Some(legacy.launch()),
        Some(&port.to_string()),
        None,
    )
    .unwrap();
    let status = daemon.connect(port, None).await.unwrap();
    assert!(status.can_restart);
    assert_eq!(status.restart_error.as_deref(), Some(DAEMON_BUSY));
    assert_eq!(status.version.as_deref(), Some("1.1.1-fixture"));
    assert_eq!(error(daemon.prepare_exit().await), DAEMON_BUSY);
    legacy.configure(json!({"activityStatus": 503}));
    assert_eq!(
        error(daemon.restart_daemon().await),
        "无法确认旧版守护进程中是否有任务，请重试"
    );
    legacy.configure(json!({"tasks": {}}));
    assert_eq!(error(daemon.restart_daemon().await), "无法读取本机任务状态");
    legacy.configure(json!({"conversations": {}}));
    assert_eq!(error(daemon.restart_daemon().await), "无法读取本机对话状态");
    legacy.configure(json!({"tasks": {"tasks": [{"status":"COMPLETED"}]}, "conversations": {"conversations": [{"activeRunId":"running"}]}}));
    assert_eq!(error(daemon.restart_daemon().await), DAEMON_BUSY);
    legacy.configure(json!({"tasks": {"tasks": [{"status":"COMPLETED"}]}, "conversations": {"conversations": [{"activeRunId":null}]}, "version":"1.2.0-fixture"}));
    let status = daemon.restart_daemon().await.unwrap();
    assert!(!status.can_restart);
    assert_eq!(status.version.as_deref(), Some("1.2.0-fixture"));
    assert!(daemon.lifecycle.lock().await.managed.is_some());
    drop(child);
    daemon.prepare_exit().await.unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn replaces_an_idle_legacy_process_when_connecting_and_recovers_a_stopped_port() {
    use crate::daemon_launch::mock_daemon::Fixture;
    let temp = tempfile::tempdir().unwrap();
    let legacy = Fixture::new(temp.path());
    let port = unused_port().await;
    let child = legacy.start_legacy(port).await;
    let daemon = Daemon::with_environment(
        temp.path().join("config"),
        Some(legacy.launch()),
        Some(&port.to_string()),
        Some(legacy.workspace.clone()),
    )
    .unwrap();
    assert!(!daemon.connect(port, None).await.unwrap().can_restart);
    let (_, mut process) = daemon.lifecycle.lock().await.managed.take().unwrap();
    process.stop().await.unwrap();
    assert_eq!(
        daemon.restart_daemon().await.unwrap().version.as_deref(),
        Some("1.2.0-fixture")
    );
    drop(child);
    daemon.prepare_exit().await.unwrap();
}

#[cfg(unix)]
pub(crate) async fn connected_bundled(
    bundled: &crate::daemon_launch::mock_daemon::Fixture,
    config: &Path,
) -> Daemon {
    let port = unused_port().await;
    let daemon = Daemon::with_environment(
        config.to_owned(),
        Some(bundled.launch()),
        Some(&port.to_string()),
        None,
    )
    .unwrap();
    daemon.connect(port, None).await.unwrap();
    daemon
}

#[test]
fn loads_local_token_from_environment_or_workspace_only_when_available() {
    let temp = tempfile::tempdir().unwrap();
    let missing = || Err(env::VarError::NotPresent);
    assert_eq!(
        error(workspace_token(temp.path(), missing())),
        "请填写守护进程数据目录中的 local-token"
    );
    fs::write(temp.path().join("local-token"), "file-fixture \n").unwrap();
    assert_eq!(
        workspace_token(temp.path(), missing()).unwrap(),
        "file-fixture"
    );
    assert_eq!(
        workspace_token(temp.path(), Ok(" environment-fixture\r\n".into())).unwrap(),
        "environment-fixture"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn closes_idle_legacy_workspace_and_recovers_it_with_the_bundled_daemon() {
    use crate::daemon_launch::mock_daemon::Fixture;
    let temp = tempfile::tempdir().unwrap();
    let fixture = Fixture::new(temp.path());
    let port = unused_port().await;
    let token = "legacy-protocol-fixture-token";
    fs::write(fixture.workspace.join("local-token"), token).unwrap();
    fixture.configure(json!({"token": token, "tasks": {"tasks": [{"status": "RUNNING"}]}}));
    let child = fixture.start_legacy(port).await;
    let daemon = Daemon::with_environment(
        temp.path().join("config"),
        Some(fixture.launch()),
        Some(&port.to_string()),
        None,
    )
    .unwrap();
    assert!(daemon.connect(port, None).await.unwrap().can_restart);
    fixture.configure(json!({"token": token}));
    daemon.prepare_exit().await.unwrap();
    assert!(!fixture.workspace.join(".daemon.lock").exists());
    drop(child);
    daemon.recover_after_update_failure().await.unwrap();
    assert!(fixture.workspace.join(".daemon.lock").exists());
    daemon.prepare_exit().await.unwrap();
}

#[tokio::test]
async fn preserves_an_authenticated_session_when_the_daemon_disconnects_during_reconnect() {
    let temp = tempfile::tempdir().unwrap();
    let server = Loopback::serve(|request| {
        if request.path == "/health" {
            return HttpReply::json(200, json!({"version": "1.2.0-fixture"}));
        }
        match request.authorization.as_deref() {
            None => HttpReply::raw(401, "requires authentication"),
            Some("Bearer established-fixture-token") => HttpReply::json(200, json!({"agents": []})),
            Some("Bearer lost-fixture-token") => HttpReply::raw(0, ""),
            _ => panic!("unexpected authorization header"),
        }
    })
    .await;
    let daemon = daemon(temp.path(), server.port, None);
    daemon
        .connect(server.port, Some("established-fixture-token".into()))
        .await
        .unwrap();
    daemon.session.lock().unwrap().token = Some("lost-fixture-token".into());
    assert_eq!(
        error(daemon.connect(server.port, None).await),
        "无法连接 ENTRA 守护进程，请检查端口"
    );
    assert_eq!(
        daemon.credentials().unwrap(),
        (server.port, Some("lost-fixture-token".into()))
    );
}

#[test]
fn only_older_known_versions_are_candidates_for_replacement() {
    assert!(is_older_daemon(Some("1.0.0")));
    for version in [
        None,
        Some("dev"),
        Some(env!("CARGO_PKG_VERSION")),
        Some("99.0.0"),
    ] {
        assert!(!is_older_daemon(version));
    }
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn checks_the_actual_bundle_listener_and_reuses_the_current_version() {
    use crate::daemon_launch::mock_daemon::Fixture;
    let temp = tempfile::tempdir().unwrap();
    let mut fixture = Fixture::new(temp.path());
    let port = unused_port().await;
    let child = fixture.start_direct_bundle(port).await;
    let launch = fixture.launch();
    let owner = launch
        .legacy_daemon(&fixture.workspace)
        .expect("direct bundle owner");
    assert!(owner.direct_bundle);
    assert!(!daemon_launch::owns_listener(&owner, unused_port().await));
    assert!(daemon_launch::owns_listener(&owner, port));
    let daemon = Daemon::with_environment(
        temp.path().join("config"),
        Some(launch),
        Some(&port.to_string()),
        Some(fixture.workspace.clone()),
    )
    .unwrap();
    fixture.configure(json!({"version":env!("CARGO_PKG_VERSION")}));
    assert!(!daemon.connect(port, None).await.unwrap().can_restart);
    assert!(daemon.lifecycle.lock().await.managed.is_none());
    fixture.configure(json!({"version":"1.0.0","tasks":{"tasks":[{"status":"WAITING_EXTERNAL"}]}}));
    assert_eq!(
        daemon
            .connect(port, None)
            .await
            .unwrap()
            .restart_error
            .as_deref(),
        Some(DAEMON_BUSY)
    );
    fixture.configure(json!({"version":"1.2.0-fixture"}));
    let status = daemon.connect(port, None).await.unwrap();
    assert!(!status.can_restart, "{:?}", status.restart_error);
    assert!(daemon.lifecycle.lock().await.managed.is_some());
    drop(child);
    daemon.prepare_exit().await.unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn broken_replacement_preserves_the_original_listener() {
    use crate::daemon_launch::mock_daemon::Fixture;
    let temp = tempfile::tempdir().unwrap();
    let fixture = Fixture::new(temp.path());
    let port = unused_port().await;
    let _child = fixture.start_legacy(port).await;
    let launch = fixture.launch();
    fs::write(fixture.resources.join("build-id"), "invalid").unwrap();
    let daemon = Daemon::with_environment(
        temp.path().join("config"),
        Some(launch),
        Some(&port.to_string()),
        Some(fixture.workspace.clone()),
    )
    .unwrap();
    let status = daemon.connect(port, None).await.unwrap();
    assert!(status.can_restart);
    assert!(status
        .restart_error
        .as_deref()
        .unwrap()
        .contains("原服务继续运行"));
    assert_eq!(status.version.as_deref(), Some("1.2.0-fixture"));
    assert!(daemon.lifecycle.lock().await.managed.is_none());
}

#[test]
fn validates_local_file_paths_and_rejects_unsafe_inputs() {
    let temp = tempfile::tempdir().unwrap();
    let file = temp.path().join("demo file (中文).txt");
    fs::write(&file, b"ok").unwrap();
    let canonical = dunce::canonicalize(&file).unwrap();
    assert_eq!(
        validate_local_file_path(file.to_str().unwrap()).unwrap(),
        canonical
    );
    let file_uri = Url::from_file_path(&file).unwrap().to_string();
    assert_eq!(validate_local_file_path(&file_uri).unwrap(), canonical);

    let dir = temp.path().join("folder");
    fs::create_dir(&dir).unwrap();
    assert!(validate_local_file_path(dir.to_str().unwrap()).is_err());
    assert!(validate_local_file_path(temp.path().join("missing.txt").to_str().unwrap()).is_err());

    #[cfg(unix)]
    {
        let link = temp.path().join("alias.txt");
        std::os::unix::fs::symlink(&file, &link).unwrap();
        assert!(validate_local_file_path(link.to_str().unwrap()).is_err());
    }

    let parent_traversal = format!("{}/../{}", temp.path().display(), "demo.txt");
    let under_regular_file = format!("{}/child.txt", file.display());
    let too_long = format!("/{}", "a".repeat(MAX_LOCAL_FILE_PATH_LEN));
    for bad in [
        "",
        "   ",
        "relative/file.txt",
        "./local.txt",
        ":leading-colon",
        "c:short-scheme",
        "1abc:digit-first",
        "custom+v1.0-x:path",
        "bad$scheme:path",
        "https://example.com/file.mp4",
        "http://127.0.0.1:3192/api/artifacts/x",
        "javascript:alert(1)",
        "data:text/plain,hi",
        "smb://server/share/file.txt",
        "file://remote-host/share/file.txt",
        "file:///tmp/a?q=1",
        "file:///tmp/a#frag",
        "file://[invalid",
        "file:///tmp/%01bad",
        "//network/share/file.txt",
        "\\\\server\\share\\file.txt",
        "/tmp/bad\0file.txt",
        "/tmp/bad\nfile.txt",
        "/tmp/bad\rfile.txt",
        parent_traversal.as_str(),
        under_regular_file.as_str(),
        too_long.as_str(),
    ] {
        assert!(validate_local_file_path(bad).is_err(), "expected reject for {bad:?}");
    }
}

#[tokio::test]
async fn media_proxy_enforces_read_only_allowlist_bounds_ranges_and_attaches_auth() {
    let temp = tempfile::tempdir().unwrap();
    let artifact_id = Uuid::new_v4().to_string();
    let stream_id = Uuid::new_v4().to_string();
    let oversized_id = Uuid::new_v4().to_string();
    let truncated_id = Uuid::new_v4().to_string();
    let artifact_path = format!("/api/artifacts/{artifact_id}");
    let stream_path = format!("/api/message-files/streams/{stream_id}");
    let oversized_path = format!("/api/artifacts/{oversized_id}");
    let truncated_path = format!("/api/artifacts/{truncated_id}");
    let expected_artifact = artifact_path.clone();
    let expected_stream = stream_path.clone();
    let expected_oversized = oversized_path.clone();
    let expected_truncated = truncated_path.clone();

    let server = Loopback::serve(move |req| {
        if req.path == "/health" {
            return HttpReply::json(200, json!({"version": "1.2.0-fixture"}));
        }
        if req.path == "/api/agents" {
            return HttpReply::json(200, json!({"agents": []}));
        }
        assert_eq!(req.authorization.as_deref(), Some("Bearer media-secret"));
        if req.path == expected_artifact {
            if req.method == "HEAD" {
                return HttpReply {
                    status: 200,
                    body: Vec::new(),
                    content_type: "video/mp4",
                    extra_headers: "Accept-Ranges: bytes\r\n",
                    advertised_length: Some(12345),
                };
            }
            if req.range.as_deref() == Some("bytes=0-2097151") {
                return HttpReply {
                    status: 206,
                    body: b"OPEN-CLAMPED".to_vec(),
                    content_type: "video/mp4",
                    extra_headers: "Accept-Ranges: bytes\r\nContent-Range: bytes 0-11/12\r\n",
                    advertised_length: None,
                };
            }
            return HttpReply {
                status: 416,
                body: b"Range Not Satisfiable".to_vec(),
                content_type: "application/json",
                extra_headers: "Content-Range: bytes */12\r\n",
                advertised_length: None,
            };
        }
        if req.path == expected_stream && req.range.as_deref() == Some("bytes=2-5") {
            return HttpReply {
                status: 206,
                body: b"2345".to_vec(),
                content_type: "audio/mpeg",
                extra_headers: "Accept-Ranges: bytes\r\nContent-Range: bytes 2-5/10\r\n",
                advertised_length: None,
            };
        }
        if req.path == expected_oversized {
            return HttpReply::raw(200, vec![0u8; MEDIA_MAX_RESPONSE_BYTES + 1]);
        }
        if req.path == expected_truncated {
            return HttpReply {
                advertised_length: Some(10),
                ..HttpReply::raw(200, "hi")
            };
        }
        HttpReply::raw(404, "not found")
    })
    .await;

    let disconnected = daemon(temp.path(), server.port, None);
    assert_eq!(disconnected.media_proxy("GET", &artifact_path, None).await.status(), 503);

    let client = daemon(temp.path(), server.port, None);
    client.connect(server.port, Some("media-secret".into())).await.unwrap();

    // URI scheme handler checks webview label, query strings, and forwards valid requests
    let other_req = tauri::http::Request::builder()
        .method("GET")
        .uri(format!("entra-media://localhost{artifact_path}"))
        .body(Vec::new())
        .unwrap();
    let other_resp = client.handle_media_scheme_request("other", &other_req).await;
    assert_eq!(other_resp.status(), 403);
    assert_eq!(other_resp.body(), b"Main window required");
    assert_eq!(other_resp.headers().get("cache-control").unwrap(), "no-store");
    assert_eq!(other_resp.headers().get("x-content-type-options").unwrap(), "nosniff");

    let query_req = tauri::http::Request::builder()
        .method("GET")
        .uri(format!("entra-media://localhost{artifact_path}?x=1"))
        .body(Vec::new())
        .unwrap();
    let query_resp = client.handle_media_scheme_request("main", &query_req).await;
    assert_eq!(query_resp.status(), 403);
    assert_eq!(query_resp.body(), b"Query strings are not allowed");

    let valid_get = tauri::http::Request::builder()
        .method("GET")
        .uri(format!("entra-media://localhost{artifact_path}"))
        .header("range", "bytes=0-")
        .body(Vec::new())
        .unwrap();
    let valid_get_resp = client.handle_media_scheme_request("main", &valid_get).await;
    assert_eq!(valid_get_resp.status(), 206);
    assert_eq!(valid_get_resp.body(), b"OPEN-CLAMPED");

    let valid_head = tauri::http::Request::builder()
        .method("HEAD")
        .uri(format!("entra-media://localhost{artifact_path}"))
        .body(Vec::new())
        .unwrap();
    let valid_head_resp = client.handle_media_scheme_request("main", &valid_head).await;
    assert_eq!(valid_head_resp.status(), 200);
    assert!(valid_head_resp.body().is_empty());

    // Open-ended range bounded to 2 MiB chunk
    let open = client.media_proxy("GET", &artifact_path, Some("bytes=0-")).await;
    assert_eq!(open.status(), 206);
    assert_eq!(open.body(), b"OPEN-CLAMPED");
    assert_eq!(open.headers().get("content-type").unwrap(), "video/mp4");
    assert_eq!(open.headers().get("content-disposition").unwrap(), "attachment");
    assert_eq!(open.headers().get("x-content-type-options").unwrap(), "nosniff");

    // HEAD keeps upstream content-length with empty body
    let head = client.media_proxy("HEAD", &artifact_path, None).await;
    assert_eq!(head.status(), 200);
    assert!(head.body().is_empty());
    assert_eq!(head.headers().get("content-length").unwrap(), "12345");

    // 416 forwarded verbatim
    let oob = client.media_proxy("GET", &artifact_path, Some("bytes=-0")).await;
    assert_eq!(oob.status(), 416);
    assert_eq!(oob.headers().get("content-range").unwrap(), "bytes */12");

    // Message file stream allowed
    let stream = client.media_proxy("GET", &stream_path, Some("bytes=2-5")).await;
    assert_eq!(stream.status(), 206);
    assert_eq!(stream.body(), b"2345");

    // Oversized upstream body rejected with 413
    let too_large = client.media_proxy("GET", &oversized_path, None).await;
    assert_eq!(too_large.status(), 413);
    assert_eq!(too_large.body(), b"Requested media range exceeds proxy chunk limit");

    // Truncated upstream stream returns 502
    let truncated = client.media_proxy("GET", &truncated_path, None).await;
    assert_eq!(truncated.status(), 502);
    assert_eq!(truncated.body(), b"Failed reading media stream");

    // Disallowed methods & paths
    assert_eq!(client.media_proxy("POST", &artifact_path, None).await.status(), 405);
    assert_eq!(client.media_proxy("DELETE", &artifact_path, None).await.status(), 405);
    let extra_slash = format!("/api/artifacts/{artifact_id}/extra");
    for bad in [
        "/api/agents",
        "/api/artifacts/not-a-uuid",
        "/api/artifacts/../agents",
        "/api/message-files",
        "/api/artifacts/00000000-0000-0000-0000-000000000000?encoding=base64",
        extra_slash.as_str(),
    ] {
        assert_eq!(client.media_proxy("GET", bad, None).await.status(), 403, "{bad}");
    }

    // HEAD response without Content-Length omits the header
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let no_len_port = listener.local_addr().unwrap().port();
    let no_len_task = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut buf = [0u8; 1024];
        let _ = tokio::io::AsyncReadExt::read(&mut socket, &mut buf).await;
        let _ = tokio::io::AsyncWriteExt::write_all(
            &mut socket,
            b"HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nConnection: close\r\n\r\n",
        )
        .await;
    });
    let no_len_daemon = daemon(temp.path(), no_len_port, None);
    no_len_daemon.session.lock().unwrap().connected = true;
    let no_len_resp = no_len_daemon.media_proxy("HEAD", &artifact_path, None).await;
    assert_eq!(no_len_resp.status(), 200);
    assert!(no_len_resp.headers().get("content-length").is_none());
    no_len_task.await.unwrap();

    // Closed upstream port returns 502
    drop(server);
    let offline_resp = client.media_proxy("GET", &artifact_path, None).await;
    assert_eq!(offline_resp.status(), 502);
    assert_eq!(offline_resp.body(), b"Daemon connection interrupted");

    // Exhaustive range bounding cases
    for (input, expected) in [
        (None, None),
        (Some(""), None),
        (Some("   "), None),
        (Some("BYTES=0-"), Some("bytes=0-2097151")),
        (Some("items=0-5"), Some("items=0-5")),
        (Some("bytes=0-1,2-3"), Some("bytes=0-1,2-3")),
        (Some("bytes=10"), Some("bytes=10")),
        (Some("bytes=abc-10"), Some("bytes=abc-10")),
        (
            Some("bytes=99999999999999999999999999-"),
            Some("bytes=99999999999999999999999999-"),
        ),
        (Some("bytes=0-abc"), Some("bytes=0-abc")),
        (
            Some("bytes=0-99999999999999999999999999"),
            Some("bytes=0-99999999999999999999999999"),
        ),
        (Some("bytes=10-99999999"), Some("bytes=10-4194313")),
    ] {
        assert_eq!(bound_media_range(input).as_deref(), expected, "range={input:?}");
    }
}

#[cfg(unix)]
#[tokio::test]
async fn start_replacement_reports_retry_unconfirmed_and_auth_failures() {
    use crate::daemon_launch::mock_daemon::Fixture;
    let temp = tempfile::tempdir().unwrap();
    let fixture = Fixture::new(temp.path());
    let build_id_path = fixture.resources.join("build-id");
    let valid_build_id = fs::read_to_string(&build_id_path).unwrap();
    let closed_port = unused_port().await;
    let daemon = Daemon::with_environment(
        temp.path().join("config"),
        Some(fixture.launch()),
        Some(&closed_port.to_string()),
        Some(fixture.workspace.clone()),
    )
    .unwrap();

    // Closed port triggers a single retry before returning the combined error
    fs::write(&build_id_path, "invalid").unwrap();
    let session = daemon.session.lock().unwrap().clone();
    {
        let mut lifecycle = daemon.lifecycle.lock().await;
        let msg = error(daemon.start_replacement(&mut lifecycle, &session).await);
        assert!(msg.starts_with("旧服务已停止，新版启动和恢复重试均失败："), "{msg}");
    }

    // Active listener on the port prevents a blind retry
    let listener = Loopback::serve(|_| HttpReply::json(200, json!({"version": "1.2.0-fixture"}))).await;
    let mut busy_session = session.clone();
    busy_session.workspace.port = listener.port;
    {
        let mut lifecycle = daemon.lifecycle.lock().await;
        let msg = error(daemon.start_replacement(&mut lifecycle, &busy_session).await);
        assert!(msg.starts_with("新版启动失败，端口状态未确认，未重复启动："), "{msg}");
    }
    drop(listener);

    // Valid daemon with mismatched token fails reconnect after attaching bearer auth
    fs::write(&build_id_path, valid_build_id).unwrap();
    fixture.configure(json!({"token": "fixture-secret", "version": "1.2.0-fixture"}));
    let mut auth_session = session;
    auth_session.token = Some("wrong-secret".into());
    {
        let mut lifecycle = daemon.lifecycle.lock().await;
        assert_eq!(
            error(daemon.start_replacement(&mut lifecycle, &auth_session).await),
            "新版已启动，但重新连接失败"
        );
        if let Some((_, mut process)) = lifecycle.managed.take() {
            process.stop().await.unwrap();
        }
    }
}
