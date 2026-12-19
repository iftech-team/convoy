//! Convoy Remote, the app's side of it (`docs/remote.md`).
//!
//! One socket to the relay carries both roles. As a host the app answers the
//! commands other devices send it by running them through the same handler its
//! own window uses, and forwards the events its window gets. As a client it
//! calls another host's commands for a window opened on that host, and passes
//! that host's events to that window.
//!
//! Nothing here knows what a command does. That is the point: every command
//! the window has is available remotely without being written twice.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use convoy_remote::{DeviceKind, Down, Events, Host, HostInfo, NotifyKind, Up, FORWARDED_EVENTS};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::ipc::{CallbackFn, InvokeBody, InvokeResponse, InvokeResponseBody};
use tauri::webview::InvokeRequest;
use tauri::{AppHandle, Emitter, Listener, Manager, Runtime, State};
use tokio::sync::{mpsc, oneshot, Notify};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async_tls_with_config, Connector};

use crate::commands::Workspace;

const NOT_REMOTE: &str = "Not available remotely";
const FIRST_DELAY: Duration = Duration::from_secs(1);
const LONGEST_DELAY: Duration = Duration::from_secs(30);
const PING_EVERY: Duration = Duration::from_secs(20);
/// The relay answers an unanswered call itself after this long; the client
/// side only needs to not wait forever if the relay never does.
const CALL_LIMIT: Duration = Duration::from_secs(convoy_remote::INVOKE_TIMEOUT_SECS + 10);

/// Commands whose effect is on the host's own screen or machine, not on its
/// workspace: opening something there, the clipboard there, keeping it awake,
/// quitting or updating it, the macOS import. Each of them answers `ok: false`.
const LOCAL_ONLY: &[&str] = &[
    "quit_now",
    "update_install",
    "update_check",
    "path_reveal",
    "files_open",
    "task_doc_open",
    "task_doc_reveal",
    "clipboard_write",
    "keep_awake",
    "macos_import_preview",
    "macos_import_run",
];

/// Commands that change which agents run. The host's own window learns that
/// from what it started itself; when a device starts or stops one, the window
/// is told by `session:changed`, which the devices get too.
const CHANGES_RUNNING: &[&str] = &[
    "session_create",
    "session_start",
    "session_stop",
    "session_hibernate",
    "session_recover",
    "chat_start",
    "task_prepare",
];

/// The `remote_*` commands a device may call: what it reads of the host's
/// window (the agents' states, the queues) and the queue's start and stop.
const REMOTE_ALLOWED: &[&str] = &[
    "remote_agent_states",
    "remote_queues",
    "remote_queue_start",
    "remote_queue_stop",
];

/// Whether a command may not be called from another device. Besides the list:
/// every `remote_*` command but those a device is meant to use (it could
/// otherwise reconfigure the host's own link), and every plugin command,
/// which is the host's own dialogs, files and notifications.
pub fn blocked(cmd: &str) -> bool {
    LOCAL_ONLY.contains(&cmd)
        || cmd.contains(':')
        || cmd.contains('|')
        || (cmd.starts_with("remote_") && !REMOTE_ALLOWED.contains(&cmd))
}

/// This app's connection settings, in `remote.json` beside the other
/// configuration. It holds the device token, so the file is private.
#[derive(Serialize, Deserialize, Clone, Default, Debug, PartialEq)]
#[serde(default)]
pub struct Config {
    pub server_url: String,
    pub token: String,
    pub device_id: String,
    pub host_enabled: bool,
    pub name: String,
}

impl Config {
    fn configured(&self) -> bool {
        !self.server_url.is_empty() && !self.token.is_empty()
    }
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Link {
    Off,
    Connecting,
    Online,
    Offline,
    /// The server no longer knows this device.
    SignedOut,
}

impl Link {
    fn as_str(self) -> &'static str {
        match self {
            Link::Off => "off",
            Link::Connecting => "connecting",
            Link::Online => "online",
            Link::Offline => "offline",
            Link::SignedOut => "signedOut",
        }
    }
}

pub struct Remote {
    path: Mutex<Option<PathBuf>>,
    config: Mutex<Config>,
    headless: bool,
    link: Mutex<(Link, Option<String>)>,
    hosts: Mutex<Vec<Host>>,
    agent_states: Mutex<HashMap<String, String>>,
    /// The projects whose task queue runs in the host's window.
    queues: Mutex<Vec<String>>,
    /// Calls made to other hosts, waiting for their answer.
    pending: Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>,
    next_call: AtomicU64,
    /// What the live connection is sent; `None` while there is none.
    out: Mutex<Option<mpsc::UnboundedSender<Up>>>,
    /// The terminals each host's window watches, sent again after a reconnect.
    watches: Mutex<HashMap<String, Vec<String>>>,
    /// Online and hosting: the cheap check before an event is serialised.
    forwarding: AtomicBool,
    /// The settings changed, or there is something to connect to now.
    wake: Notify,
}

impl Remote {
    pub fn new(headless: bool) -> Arc<Self> {
        Arc::new(Remote {
            path: Mutex::new(None),
            config: Mutex::new(Config::default()),
            headless,
            link: Mutex::new((Link::Off, None)),
            hosts: Mutex::default(),
            agent_states: Mutex::default(),
            queues: Mutex::default(),
            pending: Mutex::default(),
            next_call: AtomicU64::new(1),
            out: Mutex::default(),
            watches: Mutex::default(),
            forwarding: AtomicBool::new(false),
            wake: Notify::new(),
        })
    }

    /// Reads `remote.json` from `folder`, or starts empty.
    pub fn load(&self, folder: PathBuf) {
        let file = folder.join("remote.json");
        let config = std::fs::read(&file)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        *self.config.lock().unwrap() = config;
        *self.path.lock().unwrap() = Some(file);
    }

    fn config(&self) -> Config {
        self.config.lock().unwrap().clone()
    }

    /// Changes the settings, writes them and wakes the connection.
    fn update(&self, change: impl FnOnce(&mut Config)) -> Result<(), String> {
        let saved = {
            let mut config = self.config.lock().unwrap();
            change(&mut config);
            config.clone()
        };
        if let Some(file) = self.path.lock().unwrap().clone() {
            write_private(
                &file,
                &serde_json::to_vec_pretty(&saved).map_err(|e| e.to_string())?,
            )?;
        }
        self.wake.notify_one();
        Ok(())
    }

    fn send(&self, up: Up) -> bool {
        self.out
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|out| out.send(up).is_ok())
    }

    fn set_link(&self, link: Link, error: Option<String>) {
        *self.link.lock().unwrap() = (link, error);
        self.forwarding.store(
            link == Link::Online && self.config().host_enabled,
            Ordering::Relaxed,
        );
    }

    pub fn status(&self) -> Value {
        let (link, error) = self.link.lock().unwrap().clone();
        let config = self.config();
        json!({
            "state": link.as_str(),
            "error": error,
            "configured": config.configured(),
            "serverUrl": config.server_url,
            "name": config.name,
            "deviceId": config.device_id,
            "hostEnabled": config.host_enabled,
            "headless": self.headless,
        })
    }

    fn changed<R: Runtime>(&self, app: &AppHandle<R>) {
        let _ = app.emit("remote:status", self.status());
    }

    fn fail_pending(&self, reason: &str) {
        for (_, call) in self.pending.lock().unwrap().drain() {
            let _ = call.send(Err(reason.to_string()));
        }
    }
}

/// Writes a file only its owner can read. The token in it is the device.
fn write_private(file: &std::path::Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(folder) = file.parent() {
        std::fs::create_dir_all(folder).map_err(|e| e.to_string())?;
    }
    let scratch = file.with_extension("json.tmp");
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut handle = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&scratch)
            .map_err(|e| e.to_string())?;
        handle.write_all(bytes).map_err(|e| e.to_string())?;
    }
    #[cfg(not(unix))]
    std::fs::write(&scratch, bytes).map_err(|e| e.to_string())?;
    std::fs::rename(&scratch, file).map_err(|e| e.to_string())
}

/// A server address as typed: scheme optional, trailing slash ignored.
fn base_url(typed: &str) -> String {
    let typed = typed.trim().trim_end_matches('/');
    if typed.contains("://") {
        typed.to_string()
    } else {
        format!("https://{typed}")
    }
}

/// `http://relay:8787` → `ws://relay:8787/ws`.
fn socket_url(base: &str) -> String {
    let base = base_url(base);
    let swapped = match base.split_once("://") {
        Some(("https", rest)) => format!("wss://{rest}"),
        Some(("http", rest)) => format!("ws://{rest}"),
        _ => base,
    };
    format!("{swapped}/ws")
}

fn hostname() -> String {
    std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .ok()
        .or_else(|| std::fs::read_to_string("/etc/hostname").ok())
        .map(|name| name.trim().to_string())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "Convoy".to_string())
}

/// Started with `--headless` or `CONVOY_HEADLESS=1`: the app runs on a server
/// with no one at its window.
pub fn headless() -> bool {
    std::env::args().any(|argument| argument == "--headless")
        || std::env::var("CONVOY_HEADLESS").is_ok_and(|value| value == "1")
}

fn tls() -> Arc<rustls::ClientConfig> {
    let roots = rustls::RootCertStore {
        roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
    };
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    Arc::new(
        rustls::ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .expect("ring supports the default protocol versions")
            .with_root_certificates(roots)
            .with_no_client_auth(),
    )
}

// ------------------------------------------------------------- startup ---

/// Loads the settings, starts listening to the events a host forwards, and
/// keeps the connection. Headless, the environment may set the link up.
pub fn start<R: Runtime>(app: AppHandle<R>) {
    let remote = app.state::<Arc<Remote>>().inner().clone();
    if let Ok(folder) = app.path().app_config_dir() {
        remote.load(folder);
    }
    if remote.headless {
        if let Err(error) = configure_from_environment(&remote) {
            eprintln!("convoy: remote setup from the environment failed: {error}");
        }
    }
    forward_events(&app, &remote);
    let task_app = app.clone();
    tauri::async_runtime::spawn(async move { keep_connected(task_app, remote).await });
}

/// `CONVOY_REMOTE_URL` with `CONVOY_REMOTE_TOKEN`, or `CONVOY_REMOTE_SECRET`
/// to get a token from the relay, makes a headless app a host from its first
/// start. A token it already holds for that server is kept.
fn configure_from_environment(remote: &Remote) -> Result<(), String> {
    let Ok(url) = std::env::var("CONVOY_REMOTE_URL") else {
        return Ok(());
    };
    let url = base_url(&url);
    let name = std::env::var("CONVOY_REMOTE_NAME").unwrap_or_else(|_| hostname());
    let current = remote.config();
    if current.server_url == url && !current.token.is_empty() {
        return remote.update(|config| {
            config.name = name;
            config.host_enabled = true;
        });
    }
    let (device_id, token) = match (
        std::env::var("CONVOY_REMOTE_TOKEN"),
        std::env::var("CONVOY_REMOTE_SECRET"),
    ) {
        (Ok(token), _) => (String::new(), token),
        (_, Ok(secret)) => enroll(
            &url,
            None,
            "api/bootstrap",
            json!({"secret": secret, "name": name, "kind": "server"}),
        )?,
        _ => return Ok(()),
    };
    remote.update(|config| {
        *config = Config {
            server_url: url,
            token,
            device_id,
            host_enabled: true,
            name,
        };
    })
}

/// What a host forwards: the events its own window gets, as they are emitted.
/// `agent:state` is not among them: the window reports it, see
/// `remote_publish_state`.
fn forward_events<R: Runtime>(app: &AppHandle<R>, remote: &Arc<Remote>) {
    for name in FORWARDED_EVENTS
        .iter()
        .filter(|name| **name != "agent:state")
    {
        let remote = remote.clone();
        app.listen_any(*name, move |event| {
            if !remote.forwarding.load(Ordering::Relaxed) {
                return;
            }
            let payload = serde_json::from_str(event.payload()).unwrap_or(Value::Null);
            remote.send(Up::Event {
                name: (*name).to_string(),
                payload,
            });
        });
    }
}

// ---------------------------------------------------------- connection ---

async fn keep_connected<R: Runtime>(app: AppHandle<R>, remote: Arc<Remote>) {
    let mut delay = FIRST_DELAY;
    // A change made while starting is already in the settings read below.
    let _ = tokio::time::timeout(Duration::ZERO, remote.wake.notified()).await;
    loop {
        let config = remote.config();
        if !config.configured() {
            remote.set_link(Link::Off, None);
            remote.changed(&app);
            remote.wake.notified().await;
            delay = FIRST_DELAY;
            continue;
        }
        remote.set_link(Link::Connecting, None);
        remote.changed(&app);
        let mut welcomed = false;
        let ended = session(&app, &remote, &config, &mut welcomed).await;
        *remote.out.lock().unwrap() = None;
        remote.fail_pending("The connection to the server was lost");
        remote.hosts.lock().unwrap().clear();
        let _ = app.emit("remote:hosts", Vec::<Host>::new());
        match ended {
            // The settings changed: connect again at once, with the new ones.
            Ok(()) => {
                delay = FIRST_DELAY;
                continue;
            }
            Err(error) => {
                eprintln!("convoy: remote connection ended: {error}");
                let signed_out = error == SIGNED_OUT;
                remote.set_link(
                    if signed_out {
                        Link::SignedOut
                    } else {
                        Link::Offline
                    },
                    Some(error),
                );
                if signed_out {
                    remote.changed(&app);
                    remote.wake.notified().await;
                    delay = FIRST_DELAY;
                    continue;
                }
            }
        }
        remote.changed(&app);
        if welcomed {
            delay = FIRST_DELAY;
        }
        tokio::select! {
            _ = tokio::time::sleep(delay) => {}
            _ = remote.wake.notified() => { delay = FIRST_DELAY; continue; }
        }
        delay = (delay * 2).min(LONGEST_DELAY);
    }
}

/// What the server answers a token it no longer knows: the device was signed
/// out. Trying again cannot help; connecting afresh can.
const SIGNED_OUT: &str = "This device was signed out of the server. Connect it again.";

fn hello(remote: &Remote, config: &Config) -> Up {
    let host = config.host_enabled.then(|| HostInfo {
        name: if config.name.is_empty() {
            hostname()
        } else {
            config.name.clone()
        },
        kind: if remote.headless {
            DeviceKind::Server
        } else {
            DeviceKind::Desktop
        },
        version: env!("CARGO_PKG_VERSION").to_string(),
        platform: std::env::consts::OS.to_string(),
    });
    Up::Hello {
        host,
        client: true,
        events: Events::All,
    }
}

/// One connection, from the handshake until it ends. `Ok` means it was
/// ended on purpose, because the settings changed.
async fn session<R: Runtime>(
    app: &AppHandle<R>,
    remote: &Arc<Remote>,
    config: &Config,
    welcomed: &mut bool,
) -> Result<(), String> {
    let mut request = socket_url(&config.server_url)
        .into_client_request()
        .map_err(|e| e.to_string())?;
    request.headers_mut().insert(
        "Authorization",
        format!("Bearer {}", config.token)
            .parse()
            .map_err(|_| "The token is not valid")?,
    );
    let (socket, _) =
        connect_async_tls_with_config(request, None, false, Some(Connector::Rustls(tls())))
            .await
            .map_err(|error| match error {
                tokio_tungstenite::tungstenite::Error::Http(answer) if answer.status() == 401 => {
                    SIGNED_OUT.to_string()
                }
                other => other.to_string(),
            })?;
    let (mut sink, mut stream) = socket.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<Up>();
    let frame = |up: &Up| Message::text(serde_json::to_string(up).expect("frames serialise"));
    sink.send(frame(&hello(remote, config)))
        .await
        .map_err(|e| e.to_string())?;
    *remote.out.lock().unwrap() = Some(tx);

    let mut ping = tokio::time::interval(PING_EVERY);
    loop {
        tokio::select! {
            _ = remote.wake.notified() => return Ok(()),
            _ = ping.tick() => sink.send(Message::Ping(Default::default())).await.map_err(|e| e.to_string())?,
            Some(up) = rx.recv() => sink.send(frame(&up)).await.map_err(|e| e.to_string())?,
            incoming = stream.next() => match incoming {
                None => return Err("The server closed the connection".into()),
                Some(Err(error)) => return Err(error.to_string()),
                Some(Ok(Message::Close(_))) => return Err("The server closed the connection".into()),
                Some(Ok(Message::Text(text))) => match serde_json::from_str::<Down>(text.as_str()) {
                    Ok(down) => {
                        if matches!(down, Down::Welcome { .. }) {
                            *welcomed = true;
                        }
                        handle(app, remote, down);
                    }
                    Err(error) => eprintln!("convoy: remote frame not understood: {error}"),
                },
                Some(Ok(_)) => {}
            },
        }
    }
}

fn handle<R: Runtime>(app: &AppHandle<R>, remote: &Arc<Remote>, down: Down) {
    match down {
        Down::Welcome { device_id, .. } => {
            let _ = remote.update_quietly(|config| config.device_id = device_id);
            remote.set_link(Link::Online, None);
            remote.changed(app);
            for (host, terminals) in remote.watches.lock().unwrap().iter() {
                remote.send(Up::Watch {
                    host: host.clone(),
                    terminals: terminals.clone(),
                });
            }
        }
        Down::Hosts { hosts } => {
            *remote.hosts.lock().unwrap() = hosts.clone();
            let _ = app.emit("remote:hosts", hosts);
        }
        Down::Invoke { id, cmd, args, .. } => {
            let app = app.clone();
            let remote = remote.clone();
            tauri::async_runtime::spawn(async move {
                let answer = if remote.config().host_enabled {
                    dispatch(&app, cmd, args).await
                } else {
                    Err(NOT_REMOTE.to_string())
                };
                remote.send(match answer {
                    Ok(value) => Up::ok(id, value),
                    Err(error) => Up::err(id, error),
                });
            });
        }
        Down::Result {
            id,
            ok,
            value,
            error,
        } => {
            if let Some(call) = remote.pending.lock().unwrap().remove(&id) {
                let _ = call.send(if ok {
                    Ok(value.unwrap_or(Value::Null))
                } else {
                    Err(error.unwrap_or_else(|| "The host refused".to_string()))
                });
            }
        }
        Down::Event {
            host,
            name,
            payload,
        } => {
            let _ = app.emit_to(
                window_label(&host),
                "remote:event",
                json!({ "name": name, "payload": payload }),
            );
        }
        Down::Notify {
            host,
            kind,
            session_id,
            project_id,
            title,
            body,
            at,
        } => {
            // What this device's own agents say, its own window already knows.
            if host != remote.config().device_id {
                let _ = app.emit_to(
                    "main",
                    "remote:notify",
                    json!({ "host": host, "kind": kind, "sessionId": session_id, "projectId": project_id, "title": title, "body": body, "at": at }),
                );
            }
        }
        Down::Error { message } => eprintln!("convoy: relay: {message}"),
    }
}

impl Remote {
    /// Saves a change the relay made known, without waking the connection.
    fn update_quietly(&self, change: impl FnOnce(&mut Config)) -> Result<(), String> {
        let saved = {
            let mut config = self.config.lock().unwrap();
            let before = config.clone();
            change(&mut config);
            if *config == before {
                return Ok(());
            }
            config.clone()
        };
        match self.path.lock().unwrap().clone() {
            Some(file) => write_private(
                &file,
                &serde_json::to_vec_pretty(&saved).map_err(|e| e.to_string())?,
            ),
            None => Ok(()),
        }
    }
}

// ------------------------------------------------------------ host role ---

/// Runs a command a device asked for through the handler the window uses, as
/// if the window had called it.
async fn dispatch<R: Runtime>(
    app: &AppHandle<R>,
    cmd: String,
    args: Value,
) -> Result<Value, String> {
    if blocked(&cmd) {
        return Err(NOT_REMOTE.to_string());
    }
    let args = if args.is_null() { json!({}) } else { args };
    // These open a browser on the host; the link goes to the device, which
    // opens it where the person is.
    if cmd == "issue_open" || cmd == "task_pr_open" {
        let workspace = app.state::<Workspace>();
        let id = args["id"].as_str().unwrap_or_default();
        let url = if cmd == "issue_open" {
            crate::tasks::issue_url(&workspace, id)?
        } else {
            crate::tasks::pr_url(
                &workspace,
                id,
                args["extra"].as_u64().map(|index| index as usize),
            )?
        };
        return Ok(Value::String(url));
    }
    let window = app
        .get_webview_window("main")
        .ok_or("The host has no window")?;
    let webview: tauri::Webview<R> = window.as_ref().clone();
    let command = cmd.clone();
    let request = InvokeRequest {
        cmd,
        callback: CallbackFn(0),
        error: CallbackFn(1),
        url: webview.url().map_err(|e| e.to_string())?,
        body: InvokeBody::Json(args),
        headers: Default::default(),
        invoke_key: app.invoke_key().to_string(),
    };
    let (answer, answered) = oneshot::channel();
    // A command may block for as long as it likes, as it may in the window.
    tauri::async_runtime::spawn_blocking(move || {
        webview.on_message(
            request,
            Box::new(move |_webview, _cmd, response, _ok, _err| {
                let _ = answer.send(response);
            }),
        );
    });
    let answer = match answered
        .await
        .map_err(|_| "The command gave no answer".to_string())?
    {
        InvokeResponse::Ok(InvokeResponseBody::Json(text)) => {
            serde_json::from_str(&text).map_err(|e| e.to_string())
        }
        InvokeResponse::Ok(InvokeResponseBody::Raw(_)) => {
            Err("The command answered with raw bytes".to_string())
        }
        InvokeResponse::Err(error) => Err(match error.0 {
            Value::String(message) => message,
            other => other.to_string(),
        }),
    };
    if answer.is_ok() && CHANGES_RUNNING.contains(&command.as_str()) {
        let _ = app.emit("session:changed", "");
    }
    answer
}

/// The window of a host, opened here as a client.
pub fn window_label(host: &str) -> String {
    let safe: String = host
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    format!("remote-{safe}")
}

// ------------------------------------------------------------- commands ---

#[tauri::command]
pub fn remote_status(remote: State<'_, Arc<Remote>>) -> Value {
    remote.status()
}

#[tauri::command]
pub fn remote_hosts(remote: State<'_, Arc<Remote>>) -> Vec<Host> {
    remote.hosts.lock().unwrap().clone()
}

/// Joins a server: with a pairing code a device was given, or with the
/// server's secret. Either way the server returns this device's own token.
#[tauri::command(async)]
pub fn remote_connect(
    server_url: String,
    code: Option<String>,
    secret: Option<String>,
    name: Option<String>,
    app: AppHandle,
    remote: State<'_, Arc<Remote>>,
) -> Result<Value, String> {
    let url = base_url(&server_url);
    let name = name
        .filter(|name| !name.trim().is_empty())
        .unwrap_or_else(hostname);
    let (device_id, token) = match (
        code.filter(|c| !c.is_empty()),
        secret.filter(|s| !s.is_empty()),
    ) {
        (Some(code), _) => enroll(
            &url,
            None,
            "api/pair",
            json!({"code": code.trim(), "name": name, "kind": "desktop"}),
        )?,
        (_, Some(secret)) => enroll(
            &url,
            None,
            "api/bootstrap",
            json!({"secret": secret, "name": name, "kind": "desktop"}),
        )?,
        _ => return Err("Enter a pairing code or the server's secret".into()),
    };
    remote.update(|config| {
        let hosting = config.host_enabled;
        *config = Config {
            server_url: url,
            token,
            device_id,
            host_enabled: hosting,
            name,
        };
    })?;
    remote.changed(&app);
    Ok(remote.status())
}

fn enroll(
    base: &str,
    token: Option<&str>,
    path: &str,
    body: Value,
) -> Result<(String, String), String> {
    let answer = call("POST", &format!("{base}/{path}"), token, Some(body))?;
    let field = |key: &str| {
        answer[key]
            .as_str()
            .map(str::to_string)
            .ok_or_else(|| "The server's answer was not understood".to_string())
    };
    Ok((field("device_id")?, field("token")?))
}

#[tauri::command]
pub fn remote_forget(app: AppHandle, remote: State<'_, Arc<Remote>>) -> Result<(), String> {
    remote.update(|config| {
        *config = Config {
            name: config.name.clone(),
            ..Config::default()
        }
    })?;
    remote.changed(&app);
    Ok(())
}

#[tauri::command]
pub fn remote_set_host(
    enabled: bool,
    app: AppHandle,
    remote: State<'_, Arc<Remote>>,
) -> Result<(), String> {
    remote.update(|config| config.host_enabled = enabled)?;
    remote.changed(&app);
    Ok(())
}

/// A one-time code for another device, with the link and QR code it scans.
#[tauri::command(async)]
pub fn remote_pair_code(remote: State<'_, Arc<Remote>>) -> Result<Value, String> {
    let config = signed_in(&remote)?;
    let answer = call(
        "POST",
        &format!("{}/api/pair-codes", base_url(&config.server_url)),
        Some(&config.token),
        Some(json!({})),
    )?;
    let link = answer["link"]
        .as_str()
        .ok_or("The server's answer was not understood")?;
    let svg = qrcode::QrCode::new(link.as_bytes())
        .map_err(|e| e.to_string())?
        .render::<qrcode::render::svg::Color>()
        .min_dimensions(220, 220)
        .quiet_zone(true)
        .build();
    Ok(
        json!({ "code": answer["code"], "link": link, "expiresAt": answer["expires_at"], "qrSvg": svg }),
    )
}

#[tauri::command(async)]
pub fn remote_devices(remote: State<'_, Arc<Remote>>) -> Result<Value, String> {
    let config = signed_in(&remote)?;
    call(
        "GET",
        &format!("{}/api/devices", base_url(&config.server_url)),
        Some(&config.token),
        None,
    )
}

#[tauri::command(async)]
pub fn remote_device_revoke(id: String, remote: State<'_, Arc<Remote>>) -> Result<(), String> {
    let config = signed_in(&remote)?;
    call(
        "DELETE",
        &format!("{}/api/devices/{id}", base_url(&config.server_url)),
        Some(&config.token),
        None,
    )
    .map(|_| ())
}

fn signed_in(remote: &Remote) -> Result<Config, String> {
    let config = remote.config();
    if config.configured() {
        Ok(config)
    } else {
        Err("Not connected to a server".into())
    }
}

/// A call to the relay's HTTP API. Its errors are `{error: "<message>"}`.
fn call(
    method: &str,
    url: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> Result<Value, String> {
    let mut request = ureq::request(method, url).timeout(Duration::from_secs(15));
    if let Some(token) = token {
        request = request.set("Authorization", &format!("Bearer {token}"));
    }
    let answer = match body {
        Some(body) => request
            .set("Content-Type", "application/json")
            .send_string(&body.to_string()),
        None => request.call(),
    };
    match answer {
        Ok(response) => {
            let text = response.into_string().map_err(|e| e.to_string())?;
            Ok(serde_json::from_str(&text).unwrap_or(Value::Null))
        }
        Err(ureq::Error::Status(status, response)) => Err(response
            .into_string()
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            .and_then(|body| body["error"].as_str().map(str::to_string))
            .unwrap_or_else(|| format!("The server answered {status}"))),
        Err(error) => Err(error.to_string()),
    }
}

/// Calls a command on another host and waits for its answer.
#[tauri::command]
pub async fn remote_invoke(
    host: String,
    cmd: String,
    args: Option<Value>,
    remote: State<'_, Arc<Remote>>,
) -> Result<Value, String> {
    let id = remote.next_call.fetch_add(1, Ordering::Relaxed);
    let (answer, answered) = oneshot::channel();
    remote.pending.lock().unwrap().insert(id, answer);
    let up = Up::Invoke {
        id,
        host,
        cmd,
        args: args.unwrap_or_else(|| json!({})),
    };
    if !remote.send(up) {
        remote.pending.lock().unwrap().remove(&id);
        return Err("Not connected to the server".into());
    }
    match tokio::time::timeout(CALL_LIMIT, answered).await {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => Err("The connection to the server was lost".into()),
        Err(_) => {
            remote.pending.lock().unwrap().remove(&id);
            Err("The host did not answer in time".into())
        }
    }
}

/// The terminals a host's window has open, whose output it wants.
#[tauri::command]
pub fn remote_watch(host: String, terminals: Vec<String>, remote: State<'_, Arc<Remote>>) {
    remote
        .watches
        .lock()
        .unwrap()
        .insert(host.clone(), terminals.clone());
    remote.send(Up::Watch { host, terminals });
}

/// The window reports an agent's state: it is the one that knows what the
/// sidebar shows. Kept for devices that connect later, and forwarded.
#[tauri::command]
pub fn remote_publish_state(id: String, state: String, remote: State<'_, Arc<Remote>>) {
    {
        let mut states = remote.agent_states.lock().unwrap();
        if state == "idle" {
            states.remove(&id);
        } else {
            states.insert(id.clone(), state.clone());
        }
    }
    if remote.forwarding.load(Ordering::Relaxed) {
        remote.send(Up::Event {
            name: "agent:state".into(),
            payload: json!({ "id": id, "state": state }),
        });
    }
}

#[tauri::command]
pub fn remote_agent_states(remote: State<'_, Arc<Remote>>) -> HashMap<String, String> {
    remote.agent_states.lock().unwrap().clone()
}

/// The window reports which projects' queues run. Kept for devices that ask
/// later, and forwarded when the list changed.
#[tauri::command]
pub fn remote_publish_queues(projects: Vec<String>, remote: State<'_, Arc<Remote>>) {
    {
        let mut queues = remote.queues.lock().unwrap();
        if *queues == projects {
            return;
        }
        queues.clone_from(&projects);
    }
    if remote.forwarding.load(Ordering::Relaxed) {
        remote.send(Up::Event {
            name: "queue:changed".into(),
            payload: json!({ "projects": projects }),
        });
    }
}

#[tauri::command]
pub fn remote_queues(remote: State<'_, Arc<Remote>>) -> Vec<String> {
    remote.queues.lock().unwrap().clone()
}

/// A device asks to start the queue of a project. The queue lives in the
/// host's window, so the window is told and does what its own button does.
#[tauri::command]
pub fn remote_queue_start(project_id: String, app: AppHandle) -> Result<(), String> {
    app.emit_to(
        "main",
        "remote:queue",
        json!({ "start": true, "projectId": project_id }),
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn remote_queue_stop(project_id: String, app: AppHandle) -> Result<(), String> {
    app.emit_to(
        "main",
        "remote:queue",
        json!({ "start": false, "projectId": project_id }),
    )
    .map_err(|e| e.to_string())
}

/// A person should look: the window says so for every agent that waits or
/// finishes, whether or not it shows a notification of its own.
#[tauri::command]
pub fn remote_notify(
    kind: NotifyKind,
    session_id: Option<String>,
    project_id: Option<String>,
    title: String,
    body: String,
    remote: State<'_, Arc<Remote>>,
) {
    if remote.forwarding.load(Ordering::Relaxed) {
        remote.send(Up::Notify {
            kind,
            session_id,
            project_id,
            title,
            body,
        });
    }
}

/// Opens a window on another host, or brings the one already open forward.
#[tauri::command(async)]
pub fn remote_open_host(
    host: String,
    app: AppHandle,
    remote: State<'_, Arc<Remote>>,
) -> Result<(), String> {
    let label = window_label(&host);
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.unminimize();
        return window.set_focus().map_err(|e| e.to_string());
    }
    let name = remote
        .hosts
        .lock()
        .unwrap()
        .iter()
        .find(|known| known.id == host)
        .map(|known| known.name.clone())
        .unwrap_or_else(|| host.clone());
    let page = format!(
        "index.html?remote={}&name={}",
        percent(&host),
        percent(&name)
    );
    tauri::WebviewWindowBuilder::new(&app, label, tauri::WebviewUrl::App(page.into()))
        .title(format!("Convoy — {name}"))
        .inner_size(1280.0, 840.0)
        .min_inner_size(860.0, 560.0)
        .background_color(tauri::window::Color(255, 255, 255, 255))
        .build()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

fn percent(text: &str) -> String {
    text.bytes()
        .map(|byte| match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (byte as char).to_string()
            }
            _ => format!("%{byte:02X}"),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_acts_on_the_hosts_own_machine_is_refused() {
        for cmd in LOCAL_ONLY {
            assert!(blocked(cmd), "{cmd}");
        }
        for cmd in [
            "workspace_read",
            "sessions_for",
            "session_snapshot",
            "terminal_write",
            "issue_open",
            "task_pr_open",
        ] {
            assert!(!blocked(cmd), "{cmd}");
        }
    }

    #[test]
    fn a_device_cannot_reconfigure_the_host_through_it() {
        for cmd in [
            "remote_connect",
            "remote_forget",
            "remote_set_host",
            "remote_pair_code",
            "remote_devices",
            "remote_device_revoke",
            "remote_open_host",
            "remote_invoke",
            "remote_publish_state",
            "remote_notify",
            "remote_status",
            "remote_publish_queues",
        ] {
            assert!(blocked(cmd), "{cmd}");
        }
        for cmd in [
            "remote_agent_states",
            "remote_queues",
            "remote_queue_start",
            "remote_queue_stop",
        ] {
            assert!(!blocked(cmd), "{cmd}");
        }
    }

    #[test]
    fn plugin_commands_are_not_reachable() {
        assert!(blocked("plugin:fs|write_text_file"));
        assert!(blocked("plugin:opener|open_url"));
    }

    #[test]
    fn the_socket_address_comes_from_the_http_one() {
        assert_eq!(socket_url("http://relay:8787"), "ws://relay:8787/ws");
        assert_eq!(
            socket_url("https://relay.example/"),
            "wss://relay.example/ws"
        );
        assert_eq!(socket_url("relay.example"), "wss://relay.example/ws");
    }

    #[test]
    fn a_window_label_is_safe_and_per_host() {
        assert_eq!(window_label("ab12-cd"), "remote-ab12-cd");
        assert_eq!(window_label("a b/c"), "remote-a_b_c");
    }

    #[test]
    fn a_name_in_a_query_is_escaped() {
        assert_eq!(
            percent("Мой сервер"),
            "%D0%9C%D0%BE%D0%B9%20%D1%81%D0%B5%D1%80%D0%B2%D0%B5%D1%80"
        );
        assert_eq!(percent("a-b_c"), "a-b_c");
    }

    #[test]
    fn the_settings_file_is_private() {
        let folder = tempfile::tempdir().unwrap();
        let remote = Remote::new(false);
        remote.load(folder.path().to_path_buf());
        remote
            .update(|config| config.token = "secret".into())
            .unwrap();
        let file = folder.path().join("remote.json");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&file).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        let again = Remote::new(false);
        again.load(folder.path().to_path_buf());
        assert_eq!(again.config().token, "secret");
    }

    #[tauri::command]
    fn echo(text: String, count: u32) -> Result<String, String> {
        if count == 0 {
            return Err("Nothing to repeat".into());
        }
        Ok(text.repeat(count as usize))
    }

    #[tauri::command]
    fn quit_now() -> &'static str {
        "quit"
    }

    fn app_with_a_window() -> tauri::App<tauri::test::MockRuntime> {
        let app = tauri::test::mock_builder()
            .invoke_handler(tauri::generate_handler![echo, quit_now])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        app
    }

    #[test]
    fn a_device_calls_the_command_the_window_would() {
        let app = app_with_a_window();
        let answer = tauri::async_runtime::block_on(dispatch(
            app.handle(),
            "echo".into(),
            json!({"text": "ab", "count": 2}),
        ));
        assert_eq!(answer, Ok(json!("abab")));
    }

    #[test]
    fn a_commands_error_reaches_the_device() {
        let app = app_with_a_window();
        let answer = tauri::async_runtime::block_on(dispatch(
            app.handle(),
            "echo".into(),
            json!({"text": "ab", "count": 0}),
        ));
        assert_eq!(answer, Err("Nothing to repeat".to_string()));
    }

    #[test]
    fn a_refused_command_is_not_run() {
        let app = app_with_a_window();
        let answer =
            tauri::async_runtime::block_on(dispatch(app.handle(), "quit_now".into(), Value::Null));
        assert_eq!(answer, Err(NOT_REMOTE.to_string()));
    }

    #[test]
    fn a_command_nobody_defined_fails_instead_of_hanging() {
        let app = app_with_a_window();
        let answer =
            tauri::async_runtime::block_on(dispatch(app.handle(), "nope".into(), json!({})));
        assert!(answer.is_err(), "{answer:?}");
    }

    #[test]
    fn states_are_kept_for_devices_that_connect_later() {
        let remote = Remote::new(false);
        remote
            .agent_states
            .lock()
            .unwrap()
            .insert("s1".into(), "waiting".into());
        assert_eq!(
            remote
                .agent_states
                .lock()
                .unwrap()
                .get("s1")
                .map(String::as_str),
            Some("waiting")
        );
    }
}
