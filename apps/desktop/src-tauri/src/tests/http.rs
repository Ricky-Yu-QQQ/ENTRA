use serde_json::Value;
use std::io;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    task::JoinHandle,
};

pub(crate) struct Request {
    pub(crate) method: String,
    pub(crate) path: String,
    pub(crate) authorization: Option<String>,
    pub(crate) range: Option<String>,
    pub(crate) body: Vec<u8>,
}

impl Request {
    async fn read(socket: &mut TcpStream) -> io::Result<Self> {
        let mut socket = BufReader::new(socket);
        let mut line = String::new();
        socket.read_line(&mut line).await?;
        let mut parts = line.split_whitespace();
        let method = parts.next().unwrap_or_default().to_owned();
        let path = parts.next().unwrap_or_default().to_owned();
        let mut authorization = None;
        let mut range = None;
        let mut length = 0;
        loop {
            line.clear();
            if socket.read_line(&mut line).await? == 0 || line == "\r\n" {
                break;
            }
            let (name, value) = line.split_once(':').unwrap();
            if name.eq_ignore_ascii_case("authorization") {
                authorization = Some(value.trim().to_owned());
            }
            if name.eq_ignore_ascii_case("range") {
                range = Some(value.trim().to_owned());
            }
            if name.eq_ignore_ascii_case("content-length") {
                length = value.trim().parse().unwrap();
            }
        }
        let mut body = vec![0; length];
        socket.read_exact(&mut body).await?;
        Ok(Self {
            method,
            path,
            authorization,
            range,
            body,
        })
    }
}

pub(crate) struct HttpReply {
    pub(crate) status: u16,
    pub(crate) body: Vec<u8>,
    pub(crate) content_type: &'static str,
    pub(crate) extra_headers: &'static str,
    pub(crate) advertised_length: Option<usize>,
}

impl HttpReply {
    pub(crate) fn raw(status: u16, body: impl Into<Vec<u8>>) -> Self {
        Self {
            status,
            body: body.into(),
            content_type: "application/json",
            extra_headers: "",
            advertised_length: None,
        }
    }

    pub(crate) fn json(status: u16, value: Value) -> Self {
        Self::raw(status, value.to_string())
    }

    async fn write(self, socket: &mut TcpStream) -> io::Result<()> {
        if self.status == 0 {
            return socket.shutdown().await;
        }
        let length = self.advertised_length.unwrap_or(self.body.len());
        socket.write_all(format!(
            "HTTP/1.1 {} Fixture\r\nContent-Type: {}\r\nConnection: close\r\nContent-Length: {length}\r\n{}\r\n",
            self.status, self.content_type, self.extra_headers
        ).as_bytes()).await?;
        socket.write_all(&self.body).await?;
        socket.shutdown().await
    }
}

pub(crate) struct Loopback {
    pub(crate) port: u16,
    accept: JoinHandle<()>,
}

impl Loopback {
    pub(crate) async fn serve(respond: impl Fn(Request) -> HttpReply + Send + 'static) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let accept = tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let request = Request::read(&mut socket).await.unwrap();
                let _ = respond(request).write(&mut socket).await;
            }
        });
        Self { port, accept }
    }
}

impl Drop for Loopback {
    fn drop(&mut self) {
        self.accept.abort();
    }
}
