use serde_json::{json, Value};
use std::{path::PathBuf, process::Stdio, time::Duration};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};

const VERSION: &str = "2025-06-18";
const REQUIRED: [&str; 4] = [
    "freefall_observe",
    "freefall_run_task",
    "freefall_task_status",
    "freefall_stop",
];

async fn discover(
    input: impl AsyncRead + Unpin,
    mut output: impl AsyncWrite + Unpin,
) -> Result<(), ()> {
    let mut lines = BufReader::new(input.take(512 * 1024)).lines();
    let mut cursor = None;
    let mut found = [false; 4];
    for id in 1..=9 {
        let request = if id == 1 {
            json!({"jsonrpc":"2.0","id":id,"method":"initialize","params":{
                "protocolVersion":VERSION,"clientInfo":{"name":"forma","version":env!("CARGO_PKG_VERSION")},"capabilities":{}
            }})
        } else {
            let params = match cursor.take() {
                Some(c) => json!({"cursor":c}),
                None => json!({}),
            };
            json!({"jsonrpc":"2.0","id":id,"method":"tools/list","params":params})
        };
        output
            .write_all(format!("{request}\n").as_bytes())
            .await
            .map_err(|_| ())?;
        output.flush().await.map_err(|_| ())?;
        let reply = loop {
            let line = lines.next_line().await.map_err(|_| ())?.ok_or(())?;
            let msg: Value = serde_json::from_str(&line).map_err(|_| ())?;
            if msg["jsonrpc"] != "2.0" {
                return Err(());
            }
            if msg.get("id").is_none()
                && msg["method"]
                    .as_str()
                    .is_some_and(|s| s.starts_with("notifications/"))
            {
                continue;
            }
            if msg["id"] != id || msg.get("error").is_some() {
                return Err(());
            }
            break msg;
        };
        let result = &reply["result"];
        if id == 1 {
            if result["serverInfo"]["name"] != "freefall"
                || result["protocolVersion"] != VERSION
                || !result["capabilities"]["tools"].is_object()
            {
                return Err(());
            }
            output
                .write_all(b"{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n")
                .await
                .map_err(|_| ())?;
            continue;
        }
        for tool in result["tools"].as_array().ok_or(())? {
            for (index, name) in REQUIRED.iter().enumerate() {
                found[index] |= tool["name"] == *name;
            }
        }
        if found.iter().all(|v| *v) {
            return Ok(());
        }
        cursor = Some(result["nextCursor"].as_str().ok_or(())?.to_owned());
    }
    Err(())
}

#[tauri::command]
pub async fn freefall_check(webview: tauri::Webview) -> Result<&'static str, String> {
    crate::security::authorize(&webview)?;
    probe().await
}

fn command() -> Option<tokio::process::Command> {
    let path = std::env::var_os("FORMA_FREEFALL_CLI").map(PathBuf::from);
    #[cfg(all(windows, debug_assertions))]
    let path = path.or_else(|| {
        Some(
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("freefall-runtime/Scripts/freefall.exe"),
        )
    });
    let Some(path) = path.filter(|p| p.is_absolute() && p.is_file()) else {
        return None;
    };
    #[cfg(windows)]
    if !path
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("exe"))
    {
        return None;
    }
    let mut cmd = tokio::process::Command::new(path);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    cmd.kill_on_drop(true);
    Some(cmd)
}

async fn probe() -> Result<&'static str, String> {
    let Some(mut cmd) = command() else {
        return Ok("missing");
    };
    let Ok(mut child) = cmd
        .arg("mcp")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    else {
        return Ok("failed");
    };
    #[cfg(windows)]
    let Ok(_job) = contain(&child) else {
        return Ok("failed");
    };
    let result = tokio::time::timeout(
        Duration::from_secs(10),
        discover(child.stdout.take().unwrap(), child.stdin.take().unwrap()),
    )
    .await;
    let _ = child.kill().await;
    Ok(match result {
        Ok(Ok(())) => "compatible",
        Err(_) => "timeout",
        _ => "failed",
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "requires a trusted Freefall CLI configured via FORMA_FREEFALL_CLI"]
    async fn real_freefall_cli() {
        assert_eq!(probe().await.unwrap(), "compatible");
    }

    #[tokio::test]
    async fn checks_identity_and_paginated_tools_without_execution() {
        let init = json!({"jsonrpc":"2.0","id":1,"result":{"serverInfo":{"name":"freefall"},"protocolVersion":VERSION,"capabilities":{"tools":{}}}});
        let first = json!({"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"freefall_observe"}],"nextCursor":"more"}});
        let last = json!({"jsonrpc":"2.0","id":3,"result":{"tools":REQUIRED[1..].iter().map(|name|json!({"name":name})).collect::<Vec<_>>()}});
        let fixture = format!("{init}\n{first}\n{last}\n");
        let mut sent = vec![];
        discover(fixture.as_bytes(), &mut sent).await.unwrap();
        let methods = String::from_utf8(sent)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str::<Value>(l).unwrap()["method"].clone())
            .collect::<Vec<_>>();
        assert_eq!(
            methods,
            [
                "initialize",
                "notifications/initialized",
                "tools/list",
                "tools/list"
            ]
        );
        for bad in [
            fixture.replace("freefall_stop", "other"),
            fixture.replace("freefall", "wrong"),
            fixture.replace(VERSION, "invalid"),
            fixture.replace("\"id\":3", "\"id\":7"),
        ] {
            assert!(discover(bad.as_bytes(), tokio::io::sink()).await.is_err());
        }
    }
}

use futures_util::{SinkExt, StreamExt};
use ring::hmac;
use std::sync::Mutex;
use tokio::{
    net::TcpStream,
    sync::{oneshot, watch},
    task::JoinHandle,
};
use tokio_tungstenite::{tungstenite::Message, WebSocketStream};

// The Windows Python launcher can start a separate interpreter. Keep both
// processes in a private job so closing the last handle terminates the tree.
#[cfg(windows)]
fn contain(
    child: &tokio::process::Child,
) -> windows::core::Result<std::os::windows::io::OwnedHandle> {
    use std::os::windows::io::FromRawHandle;
    use windows::Win32::{Foundation::HANDLE, System::JobObjects::*};
    unsafe {
        let job = CreateJobObjectW(None, None)?;
        let owner = std::os::windows::io::OwnedHandle::from_raw_handle(job.0);
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            std::mem::size_of_val(&limits) as u32,
        )?;
        AssignProcessToJobObject(
            job,
            HANDLE(
                child
                    .raw_handle()
                    .ok_or_else(windows::core::Error::from_thread)?,
            ),
        )?;
        Ok(owner)
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    Start,
    Status,
    Stop,
}

struct Frame {
    jpeg: Vec<u8>,
    sent: oneshot::Sender<()>,
}

// Per-session state prevents a key from an earlier session arming Stop.
#[cfg(any(windows, test))]
#[derive(Default)]
struct EscapeGesture {
    pressed: bool,
    first: Option<u32>,
}

#[cfg(any(windows, test))]
impl EscapeGesture {
    fn update(&mut self, down: bool, ms: u32) -> bool {
        if !down {
            self.pressed = false;
            return false;
        }
        if self.pressed {
            return false;
        }
        self.pressed = true;
        if self
            .first
            .take()
            .is_some_and(|first| ms.wrapping_sub(first) <= 600)
        {
            return true;
        }
        self.first = Some(ms);
        false
    }
}

struct Worker {
    #[cfg(windows)]
    escape: EscapeGesture,
    frames: tokio::sync::mpsc::Sender<Frame>,
    stop: oneshot::Sender<()>,
    status: watch::Receiver<&'static str>,
    task: JoinHandle<&'static str>,
}
#[derive(Default)]
pub struct Engine(Mutex<Option<Worker>>);

impl Engine {
    // Invoked by the existing keyboard hook. Never wait on a lock or I/O.
    #[cfg(windows)]
    pub fn escape(&self, down: bool, ms: u32) -> bool {
        let Ok(mut slot) = self.0.try_lock() else {
            return false;
        };
        let Some(worker) = slot.as_mut() else {
            return false;
        };
        if worker.task.is_finished() || !worker.escape.update(down, ms) {
            return false;
        }
        if let Some(worker) = slot.take() {
            let _ = worker.stop.send(());
        }
        true
    }

    pub fn shutdown(&self) {
        if let Some(worker) = self.0.lock().unwrap().take() {
            let _ = worker.stop.send(());
        }
    }
    async fn control(&self, action: Action) -> &'static str {
        let worker = {
            let mut slot = self.0.lock().unwrap();
            if matches!(action, Action::Stop) {
                slot.take()
            } else {
                if matches!(action, Action::Start)
                    && slot.as_ref().is_none_or(|w| w.task.is_finished())
                {
                    let Some(cmd) = command() else {
                        return "missing";
                    };
                    let (stop, cancel) = oneshot::channel();
                    let (frames, input) = tokio::sync::mpsc::channel(1);
                    let (tx, status) = watch::channel("starting");
                    let task = tokio::spawn(async move {
                        let result = run(cmd, cancel, &tx, input).await;
                        tx.send_replace(result);
                        result
                    });
                    *slot = Some(Worker {
                        #[cfg(windows)]
                        escape: EscapeGesture::default(),
                        frames,
                        stop,
                        status,
                        task,
                    });
                }
                return slot.as_ref().map_or("stopped", |w| *w.status.borrow());
            }
        };
        if let Some(worker) = worker {
            let requested = worker.stop.send(()).is_ok();
            match worker.task.await {
                Ok("stopped") => (),
                Ok(_) if !requested => (),
                _ => return "failed",
            }
        }
        "stopped"
    }
}

#[tauri::command]
pub async fn freefall_engine(
    webview: tauri::Webview,
    engine: tauri::State<'_, Engine>,
    action: Action,
) -> Result<&'static str, String> {
    crate::security::authorize(&webview)?;
    Ok(engine.control(action).await)
}

fn random_token() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

async fn connect(port: u16, token: &str) -> Option<WebSocketStream<TcpStream>> {
    let tcp = loop {
        if let Ok(stream) = TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, port)).await {
            break stream;
        }
        tokio::time::sleep(Duration::from_millis(75)).await;
    };
    let (mut ws, _) =
        tokio_tungstenite::client_async(format!("ws://127.0.0.1:{port}/v1/session"), tcp)
            .await
            .ok()?;
    let key = hmac::Key::new(hmac::HMAC_SHA256, token.as_bytes());
    let nonce = random_token();
    let proof = hmac::sign(&key, format!("freefall owner app\n{nonce}").as_bytes());
    let proof: String = proof.as_ref().iter().map(|b| format!("{b:02x}")).collect();
    let init = json!({"type":"session.create","data":{"capture":"app","app_notes":false,"mode":"dry-run","modes":["dry-run"],"confirmations":true,"owner_nonce":nonce,"owner_proof":proof}});
    ws.send(Message::text(init.to_string())).await.ok()?;
    let reply: Value = serde_json::from_str(ws.next().await?.ok()?.to_text().ok()?).ok()?;
    if reply["type"] != "session.created" {
        return None;
    }
    let hex = reply["data"]["owner_proof"].as_str()?;
    if hex.len() != 64 || !hex.is_ascii() {
        return None;
    }
    let mut tag = [0u8; 32];
    for (i, byte) in tag.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).ok()?;
    }
    hmac::verify(
        &key,
        format!("freefall owner brain\n{nonce}").as_bytes(),
        &tag,
    )
    .ok()?;
    Some(ws)
}

async fn run(
    mut cmd: tokio::process::Command,
    mut cancel: oneshot::Receiver<()>,
    status: &watch::Sender<&'static str>,
    mut input: tokio::sync::mpsc::Receiver<Frame>,
) -> &'static str {
    let Ok(listener) = std::net::TcpListener::bind(("127.0.0.1", 0)) else {
        return "failed";
    };
    let Ok(addr) = listener.local_addr() else {
        return "failed";
    };
    // Freefall writes its control socket or endpoint file under the profile.
    // Isolate the diagnostic session from user configuration and other engines.
    let Ok(profile) = tempfile::tempdir() else {
        return "failed";
    };
    cmd.env("HOME", profile.path())
        .env("USERPROFILE", profile.path());
    let token = random_token();
    drop(listener);
    let Ok(mut child) = cmd
        .args([
            "serve",
            "--host",
            "127.0.0.1",
            "--port",
            &addr.port().to_string(),
            "--provider",
            "fake",
            "--decider",
            "local",
            "--only-named-hosted",
        ])
        .env("FREEFALL_OWNER_TOKEN", &token)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    else {
        return "failed";
    };
    #[cfg(windows)]
    let Ok(_job) = contain(&child) else {
        return "failed";
    };
    let session = async {
        let mut ws =
            match tokio::time::timeout(Duration::from_secs(10), connect(addr.port(), &token)).await
            {
                Ok(Some(ws)) => ws,
                Ok(None) => return "failed",
                Err(_) => return "timeout",
            };
        status.send_replace("connected");
        let start = std::time::Instant::now();
        let mut sequence = 0u32;
        loop {
            tokio::select! {
                message=ws.next()=>{
                    let Some(Ok(msg))=message else{break};
                    if msg.is_close(){break}
                    if msg.is_ping() && ws.flush().await.is_err(){break}
                    if let Message::Text(text)=msg {
                        let Ok(event)=serde_json::from_str::<Value>(&text) else{break};
                        if event["type"]=="error"{break}
                    }
                }
                request=input.recv()=>{
                    let Some(frame)=request else{break};
                    if frame.sent.is_closed(){continue}
                    let Some(next)=sequence.checked_add(1) else{break};
                    sequence=next;
                    let send=write_frame(&mut ws,sequence,start.elapsed().as_secs_f64(),frame.jpeg);
                    if !matches!(tokio::time::timeout(Duration::from_secs(2),send).await,Ok(Ok(()))){break}
                    let _=frame.sent.send(());
                }
            }
        }
        "failed"
    };
    let state = tokio::select! {
        biased;
        _=&mut cancel=>"stopped",
        _=child.wait()=>return "failed",
        state=session=>state
    };
    if child.kill().await.is_err() && !matches!(child.try_wait(), Ok(Some(_))) {
        return "failed";
    }
    state
}

#[cfg(test)]
mod engine_tests {
    use super::*;

    #[test]
    fn emergency_stop_requires_two_distinct_taps() {
        let mut gesture = EscapeGesture::default();
        assert!(!gesture.update(true, 10));
        assert!(!gesture.update(true, 50));
        assert!(!gesture.update(false, 100));
        assert!(!gesture.update(true, 620));
        assert!(!gesture.update(false, 700));
        assert!(gesture.update(true, 1000));
        let mut wrapped = EscapeGesture::default();
        assert!(!wrapped.update(true, u32::MAX - 5));
        assert!(!wrapped.update(false, 0));
        assert!(wrapped.update(true, 20));
    }

    #[tokio::test]
    async fn status_and_stop_do_not_spawn() {
        let engine = Engine::default();
        assert_eq!(engine.control(Action::Status).await, "stopped");
        assert_eq!(engine.control(Action::Stop).await, "stopped");
        assert!(engine.0.lock().unwrap().is_none());
    }

    #[tokio::test]
    async fn rejects_unverified_session() {
        let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = server.local_addr().unwrap().port();
        let task = tokio::spawn(async move {
            let mut ws = tokio_tungstenite::accept_async(server.accept().await.unwrap().0)
                .await
                .unwrap();
            let msg = ws.next().await.unwrap().unwrap();
            let init: Value = serde_json::from_str(msg.to_text().unwrap()).unwrap();
            assert_eq!(init["data"]["modes"], json!(["dry-run"]));
            assert!(init["data"].get("owner_token").is_none());
            ws.send(Message::text(
                json!({"type":"session.created","data":{"owner_proof":"0".repeat(64)}}).to_string(),
            ))
            .await
            .unwrap();
        });
        assert!(connect(port, &random_token()).await.is_none());
        task.await.unwrap();
    }

    #[tokio::test]
    #[ignore = "requires trusted Freefall CLI"]
    async fn real_freefall_engine() {
        let engine = Engine::default();
        for _ in 0..2 {
            assert_eq!(engine.control(Action::Start).await, "starting");
            tokio::time::timeout(Duration::from_secs(12), async {
                while engine.control(Action::Status).await == "starting" {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
            })
            .await
            .unwrap();
            assert_eq!(engine.control(Action::Status).await, "connected");
            assert_eq!(engine.control(Action::Start).await, "connected");
            assert_eq!(engine.control(Action::Stop).await, "stopped");
        }
        engine.control(Action::Start).await;
        assert_eq!(engine.control(Action::Stop).await, "stopped");
    }
}

fn decode_frame(encoded: &str) -> Result<Vec<u8>, &'static str> {
    use base64::Engine as _;
    use image::ImageDecoder;
    let invalid = "Invalid window frame";
    if encoded.len() > 2 * 1024 * 1024 {
        return Err(invalid);
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .map_err(|_| invalid)?;
    let decoder =
        image::codecs::jpeg::JpegDecoder::new(std::io::Cursor::new(&bytes)).map_err(|_| invalid)?;
    let (width, height) = decoder.dimensions();
    if width == 0 || height == 0 || width > 1280 || height > 720 {
        return Err(invalid);
    }
    // Reject truncated or malformed data before forwarding to the local process.
    let mut pixels = vec![0; decoder.total_bytes() as usize];
    decoder.read_image(&mut pixels).map_err(|_| invalid)?;
    Ok(bytes)
}

#[tauri::command]
pub async fn freefall_frame(
    webview: tauri::Webview,
    engine: tauri::State<'_, Engine>,
    image: String,
) -> Result<(), String> {
    crate::security::authorize(&webview)?;
    engine.forward(image).await.map_err(str::to_owned)
}

impl Engine {
    async fn forward(&self, image: String) -> Result<(), &'static str> {
        let closed = "No connected Freefall session";
        let frames = {
            let slot = self.0.lock().unwrap();
            let worker = slot.as_ref().ok_or(closed)?;
            if *worker.status.borrow() != "connected" {
                return Err(closed);
            }
            worker.frames.clone()
        };
        let permit = frames
            .try_reserve()
            .map_err(|_| "Frame queue unavailable")?;
        let jpeg = tokio::task::spawn_blocking(move || decode_frame(&image))
            .await
            .map_err(|_| "Image decoding failed")??;
        let (sent, receipt) = oneshot::channel();
        permit.send(Frame { jpeg, sent });
        tokio::time::timeout(Duration::from_secs(3), receipt)
            .await
            .map_err(|_| "Frame send timed out")?
            .map_err(|_| closed)
    }
}

// Freefall v1 media header is Python struct >BdI. Completion means socket
// write only. The protocol has no per-frame acknowledgement.
async fn write_frame(
    ws: &mut WebSocketStream<TcpStream>,
    seq: u32,
    ts: f64,
    jpeg: Vec<u8>,
) -> Result<(), tokio_tungstenite::tungstenite::Error> {
    let mut packet = Vec::with_capacity(13 + jpeg.len());
    packet.push(1);
    packet.extend_from_slice(&ts.to_be_bytes());
    packet.extend_from_slice(&seq.to_be_bytes());
    packet.extend_from_slice(&jpeg);
    ws.send(Message::Binary(packet.into())).await?;
    let meta = json!({"type":"media.frame.meta","data":{"seq":seq}});
    ws.send(Message::text(meta.to_string())).await
}

#[cfg(test)]
mod frame_tests {
    use super::*;
    use base64::{engine::general_purpose::STANDARD, Engine as _};

    fn sample(width: u32, height: u32) -> Vec<u8> {
        let mut bytes = vec![];
        image::codecs::jpeg::JpegEncoder::new(&mut bytes)
            .encode(
                &vec![128; (width * height * 3) as usize],
                width,
                height,
                image::ExtendedColorType::Rgb8,
            )
            .unwrap();
        bytes
    }

    #[tokio::test]
    async fn frames_require_a_session_and_bounded_jpeg() {
        let jpeg = sample(32, 24);
        let encoded = STANDARD.encode(&jpeg);
        assert_eq!(decode_frame(&encoded).unwrap(), jpeg);
        assert!(Engine::default().forward(encoded).await.is_err());
        assert!(decode_frame("!").is_err());
        assert!(decode_frame(&STANDARD.encode(b"not an image")).is_err());
        assert!(decode_frame(&STANDARD.encode(sample(1281, 1))).is_err());
        assert!(decode_frame(&STANDARD.encode(sample(1, 721))).is_err());
        assert!(decode_frame(&"A".repeat(2 * 1024 * 1024 + 1)).is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    #[ignore = "requires a trusted Freefall v0.3.0 CLI"]
    async fn real_freefall_frame_roundtrip() {
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let home = tempfile::tempdir().unwrap();
        let token = random_token();
        let mut child = command()
            .unwrap()
            .args([
                "serve",
                "--host",
                "127.0.0.1",
                "--port",
                &port.to_string(),
                "--provider",
                "fake",
                "--decider",
                "local",
                "--only-named-hosted",
            ])
            .env("HOME", home.path())
            .env("FREEFALL_OWNER_TOKEN", &token)
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        tokio::time::timeout(Duration::from_secs(12), async {
            let mut ws = connect(port, &token).await.unwrap();
            for seq in 1..=2 {
                let jpeg = sample(32 * seq, 24);
                write_frame(&mut ws, seq, seq as f64, jpeg.clone())
                    .await
                    .unwrap();
                // A control request may be scheduled before the media handler.
                loop {
                    let path = home.path().join(format!(".freefall/control-{port}.sock"));
                    let mut reader =
                        BufReader::new(tokio::net::UnixStream::connect(path).await.unwrap());
                    reader
                        .get_mut()
                        .write_all(b"{\"op\":\"observe\"}\n")
                        .await
                        .unwrap();
                    let mut line = String::new();
                    reader.read_line(&mut line).await.unwrap();
                    let response: Value = serde_json::from_str(&line).unwrap();
                    let observed = &response["value"];
                    if observed["seq"] == seq {
                        assert_eq!(observed["mode"], "dry-run");
                        assert_eq!(observed["jpeg"], STANDARD.encode(&jpeg));
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
            }
        })
        .await
        .unwrap();
        child.kill().await.unwrap();
    }
}
