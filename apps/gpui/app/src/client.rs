//! HTTP to the coordinator on this computer. It speaks HTTP/1.0 over a loopback socket: every reply
//! ends with the connection, so neither chunking nor keep-alive has to be understood.

use std::{
    io::{BufRead, BufReader, Read, Write},
    net::{Shutdown, SocketAddr, TcpStream},
    time::{Duration, Instant},
};

use futures::channel::{mpsc, oneshot};
use serde::de::DeserializeOwned;

/// The largest reply read; the coordinator's own snapshots stay far below it.
const MAX_REPLY: u64 = 256 * 1024 * 1024;

#[derive(Clone, Debug)]
pub struct RequestError {
    /// The HTTP status, or 0 when there was no reply.
    pub status: u16,
    pub message: String,
}
impl RequestError {
    pub fn new(status: u16, message: impl Into<String>) -> Self {
        Self { status, message: message.into() }
    }
}
pub type Reply<T> = Result<T, RequestError>;

/// Where the coordinator listens and the token that opens it. Never logged.
#[derive(Clone, PartialEq, Eq)]
pub struct Client {
    pub address: SocketAddr,
    pub token: String,
}

pub struct Response {
    pub status: u16,
    pub etag: Option<String>,
    pub body: Vec<u8>,
}

impl Client {
    fn open(
        &self,
        method: &str,
        path: &str,
        headers: &str,
        body: &str,
        timeout: Duration,
    ) -> std::io::Result<TcpStream> {
        let mut stream = TcpStream::connect_timeout(&self.address, timeout.min(Duration::from_secs(5)))?;
        stream.set_nodelay(true)?;
        stream.set_write_timeout(Some(timeout))?;
        stream.set_read_timeout(Some(timeout))?;
        let content = if body.is_empty() {
            String::new()
        } else {
            format!("Content-Type: application/json\r\nContent-Length: {}\r\n", body.len())
        };
        // One write: `write!` on the socket itself sends every piece as its own packet.
        let request = format!(
            "{method} {path} HTTP/1.0\r\nHost: {}\r\nAuthorization: Bearer {}\r\n{headers}{content}\r\n{body}",
            self.address, self.token
        );
        stream.write_all(request.as_bytes())?;
        Ok(stream)
    }

    /// One request, on the calling thread. A status of 400 or more is an error with the coordinator's
    /// own message; 304 is a reply without a body.
    pub fn send(
        &self,
        method: &str,
        path: &str,
        body: Option<&serde_json::Value>,
        etag: Option<&str>,
        timeout: Duration,
    ) -> Reply<Response> {
        let deadline = Instant::now() + timeout;
        let failed = |error: std::io::Error| {
            use std::io::ErrorKind::{TimedOut, WouldBlock};
            let slow = matches!(error.kind(), TimedOut | WouldBlock);
            RequestError::new(
                0,
                if slow {
                    "The coordinator took too long to respond."
                } else {
                    "The coordinator could not be reached."
                },
            )
        };
        let headers = etag.map(|etag| format!("If-None-Match: \"{etag}\"\r\n")).unwrap_or_default();
        let body = body.map(ToString::to_string).unwrap_or_default();
        let stream = self.open(method, path, &headers, &body, timeout).map_err(failed)?;
        let mut reader = BufReader::new(stream);
        let (status, etag) = head(&mut reader).map_err(failed)?;
        let mut body = Vec::new();
        let mut part = [0; 64 * 1024];
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(failed(std::io::ErrorKind::TimedOut.into()));
            }
            reader.get_ref().set_read_timeout(Some(left)).map_err(failed)?;
            match reader.read(&mut part).map_err(failed)? {
                0 => break,
                read => body.extend_from_slice(&part[..read]),
            }
            if body.len() as u64 > MAX_REPLY {
                return Err(RequestError::new(0, "The coordinator could not be reached."));
            }
        }
        if status < 400 {
            return Ok(Response { status, etag, body });
        }
        let message = serde_json::from_slice::<serde_json::Value>(&body)
            .ok()
            .and_then(|body| body.get("error")?.as_str().map(str::to_owned))
            .unwrap_or_else(|| format!("Coordinator returned HTTP {status}."));
        Err(RequestError::new(status, message))
    }

    pub fn request<T: DeserializeOwned>(
        &self,
        method: &str,
        path: &str,
        body: Option<&serde_json::Value>,
        timeout: Duration,
    ) -> Reply<T> {
        decode(&self.send(method, path, body, None, timeout)?.body)
    }

    /// The coordinator's event stream, read on its own thread until the returned handle is dropped.
    pub fn events(&self) -> (EventStream, mpsc::UnboundedReceiver<Event>) {
        let (sender, receiver) = mpsc::unbounded();
        let (client, (socket, opened)) = (self.clone(), std::sync::mpsc::channel());
        std::thread::spawn(move || {
            let read = || -> std::io::Result<()> {
                // The coordinator writes a heartbeat well within this, so a silent stream is a dead one.
                let stream = client.open(
                    "GET",
                    "/api/events",
                    "Accept: text/event-stream\r\n",
                    "",
                    Duration::from_secs(90),
                )?;
                let _ = socket.send(stream.try_clone()?);
                let mut reader = BufReader::new(stream);
                if head(&mut reader)?.0 != 200 {
                    return Ok(());
                }
                for line in reader.lines() {
                    let event = match line?.strip_prefix("event: ") {
                        Some("ready") => Event::Ready,
                        Some("monitoring") => Event::Monitoring,
                        Some("progress") => Event::Progress,
                        Some("application") => Event::Application,
                        _ => continue,
                    };
                    if sender.unbounded_send(event).is_err() {
                        break;
                    }
                }
                Ok(())
            };
            let _ = read();
        });
        (EventStream(opened), receiver)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Event {
    Ready,
    Monitoring,
    Progress,
    Application,
}
/// Closes the stream's socket when dropped, which ends its thread.
pub struct EventStream(std::sync::mpsc::Receiver<TcpStream>);
impl Drop for EventStream {
    fn drop(&mut self) {
        if let Ok(stream) = self.0.try_recv() {
            let _ = stream.shutdown(Shutdown::Both);
        }
    }
}

/// The status and ETag of a reply, leaving the reader at its body.
fn head(reader: &mut BufReader<TcpStream>) -> std::io::Result<(u16, Option<String>)> {
    let mut limited = reader.take(64 * 1024);
    let mut line = String::new();
    limited.read_line(&mut line)?;
    let status = line.split(' ').nth(1).and_then(|status| status.parse().ok());
    let status = status.ok_or(std::io::ErrorKind::InvalidData)?;
    let mut etag = None;
    loop {
        line.clear();
        if limited.read_line(&mut line)? == 0 || line == "\r\n" {
            return Ok((status, etag));
        }
        if let Some((name, value)) = line.split_once(':')
            && name.eq_ignore_ascii_case("etag")
        {
            etag = Some(value.trim().trim_start_matches("W/").trim_matches('"').to_owned());
        }
    }
}

/// A malformed body means a mismatched coordinator version.
pub fn decode<T: DeserializeOwned>(body: &[u8]) -> Reply<T> {
    serde_json::from_slice(body).map_err(|_| {
        RequestError::new(
            0,
            "The coordinator returned an unexpected response. Reconnect to a matching Versionstead version.",
        )
    })
}

/// Runs blocking work on its own thread, so a slow reply never holds up GPUI's small pool.
pub fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> T + Send + 'static,
) -> impl Future<Output = Option<T>> {
    let (sender, receiver) = oneshot::channel();
    std::thread::spawn(move || {
        let _ = sender.send(work());
    });
    async move { receiver.await.ok() }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    /// Serves one canned reply and returns what was asked.
    fn serve(reply: &'static str) -> (Client, std::thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let client = Client { address: listener.local_addr().unwrap(), token: "secret".into() };
        let served = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut asked = [0; 4096];
            let read = stream.read(&mut asked).unwrap();
            stream.write_all(reply.as_bytes()).unwrap();
            String::from_utf8_lossy(&asked[..read]).into_owned()
        });
        (client, served)
    }

    #[test]
    fn sends_the_token_and_reads_the_body_and_etag() {
        let (client, served) = serve("HTTP/1.1 200 OK\r\nETag: \"r1\"\r\n\r\n{\"accepted\":true}");
        let body = serde_json::json!({"target": "all"});
        let reply =
            client.send("POST", "/api/scans", Some(&body), Some("r0"), Duration::from_secs(5)).unwrap();
        assert_eq!(
            (reply.status, reply.etag.as_deref(), &reply.body[..]),
            (200, Some("r1"), &b"{\"accepted\":true}"[..])
        );
        let asked = served.join().unwrap();
        assert!(asked.starts_with("POST /api/scans HTTP/1.0\r\n"));
        assert!(
            asked.contains("Authorization: Bearer secret\r\n") && asked.contains("If-None-Match: \"r0\"\r\n")
        );
        assert!(asked.ends_with("Content-Length: 16\r\n\r\n{\"target\":\"all\"}"));
    }

    #[test]
    fn reports_the_coordinators_own_message() {
        let (client, _served) = serve("HTTP/1.1 409 Conflict\r\n\r\n{\"error\":\"A scan is running.\"}");
        let error = client.send("GET", "/x", None, None, Duration::from_secs(5)).err().unwrap();
        assert_eq!((error.status, error.message.as_str()), (409, "A scan is running."));
    }
}
