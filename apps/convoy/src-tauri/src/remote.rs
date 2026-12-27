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
use tokio::sync::mpsc::error::TrySendError;
use tokio::sync::{mpsc, oneshot, Notify};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async_tls_with_config, Connector};

use crate::commands::Workspace;

const NOT_REMOTE: &str = "Not available remotely";
const FIRST_DELAY: Duration = Duration::from_secs(1);
const LONGEST_DELAY: Duration = Duration::from_secs(30);
const PING_EVERY: Duration = Duration::from_secs(20);
/// A connection that has said nothing for this long, not even a pong, is dead.
const SILENCE_LIMIT: Duration = Duration::from_secs(60);
/// A write that has not gone out in this long means the peer does not read.
const WRITE_LIMIT: Duration = Duration::from_secs(15);
/// Frames waiting to be sent. Beyond it terminal output is dropped, and
/// anything else ends the connection, which is made again from scratch.
const OUTBOX: usize = 4096;
/// The relay answers an unanswered call itself after this long; the client
/// side only needs to not wait forever if the relay never does.
const CALL_LIMIT: Duration = Duration::from_secs(convoy_remote::INVOKE_TIMEOUT_SECS + 10);

/// Commands whose effect is on the host's own screen or machine, not on its
/// workspace: opening something there, the clipboard there, keeping it awake,
/// quitting or updating it, the macOS import. Each of them answers `ok: false`.
const LOCAL_ONLY: &[&str] = &[
    "quit_now",
    "mcp_decide",
    "mcp_forget",
    "update_install",
    "update_check",
    "path_reveal",
    "browser_open",
    "browser_send",
    "browser_control",
    "browser_window",
    "shell_open",
    "files_open",
    "task_doc_open",
    "task_doc_reveal",
    "clipboard_write",
    "image_read",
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
    "session_fork",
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
    /// The pairing code a headless host last joined with. A code is good once:
    /// one that is still in the environment after it was used is not asked again.
    pub code_used: String,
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

/// What a headless app was started with, `CONVOY_REMOTE_*`. Taken out of the
/// process environment at the very start (see [`take_environment`]), so the
/// agents and commands this app starts never inherit a secret.
#[derive(Default, Clone, Debug, PartialEq)]
pub struct Environment {
    pub url: Option<String>,
    pub token: Option<String>,
    /// A one-time pairing code: it is spent on first use, so it is harmless
    /// afterwards.
    pub code: Option<String>,
    pub secret: Option<String>,
    pub name: Option<String>,
}

/// Reads every `CONVOY_REMOTE_*` variable and removes it from the environment.
/// Called before anything else runs, so no thread is reading the environment
/// and no child process has been started yet.
pub fn take_environment() -> Environment {
    let mut taken = Environment::default();
    for (key, value) in std::env::vars_os() {
        let Some(key) = key.to_str().filter(|key| key.starts_with("CONVOY_REMOTE_")) else {
            continue;
        };
        let value = value.to_str().map(str::to_string);
        match key {
            "CONVOY_REMOTE_URL" => taken.url = value,
            "CONVOY_REMOTE_TOKEN" => taken.token = value,
            "CONVOY_REMOTE_CODE" => taken.code = value,
            "CONVOY_REMOTE_SECRET" => taken.secret = value,
            "CONVOY_REMOTE_NAME" => taken.name = value,
            _ => {}
        }
        std::env::remove_var(key);
    }
    taken
}

/// The live connection, as the rest of the app sees it.
struct Conn {
    id: u64,
    tx: mpsc::Sender<Up>,
    /// Told when something that must not be lost could not be queued.
    broken: Arc<Notify>,
}

pub struct Remote {
    path: Mutex<Option<PathBuf>>,
    config: Mutex<Config>,
    /// One change to the settings at a time: file first, then memory.
    saving: Mutex<()>,
    environment: Environment,
    /// A headless app that was signed out gets a new token the next time.
    reenroll: AtomicBool,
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
    out: Mutex<Option<Conn>>,
    next_conn: AtomicU64,
    /// The terminals each host's window watches, sent again after a reconnect.
    watches: Mutex<HashMap<String, Vec<String>>>,
    /// Online and hosting: the cheap check before an event is serialised.
    forwarding: AtomicBool,
    /// The settings changed, or there is something to connect to now.
    wake: Notify,
}

impl Remote {
    #[cfg(test)]
    pub fn new(headless: bool) -> Arc<Self> {
        Remote::with_environment(headless, Environment::default())
    }

    pub fn with_environment(headless: bool, environment: Environment) -> Arc<Self> {
        Arc::new(Remote {
            path: Mutex::new(None),
            config: Mutex::new(Config::default()),
            saving: Mutex::new(()),
            environment,
            reenroll: AtomicBool::new(false),
            headless,
            link: Mutex::new((Link::Off, None)),
            hosts: Mutex::default(),
            agent_states: Mutex::default(),
            queues: Mutex::default(),
            pending: Mutex::default(),
            next_call: AtomicU64::new(1),
            out: Mutex::default(),
            next_conn: AtomicU64::new(1),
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

    /// Changes the settings, writes them, and only then makes them the ones in
    /// use. With `wake` the connection is made again with them.
    fn store(&self, change: impl FnOnce(&mut Config), wake: bool) -> Result<(), String> {
        let _one_at_a_time = self.saving.lock().unwrap();
        let mut next = self.config();
        change(&mut next);
        if next == self.config() {
            return Ok(());
        }
        if let Some(file) = self.path.lock().unwrap().clone() {
            write_private(
                &file,
                &serde_json::to_vec_pretty(&next).map_err(|e| e.to_string())?,
            )?;
        }
        *self.config.lock().unwrap() = next;
        // Hosting turned off stops forwarding at once, not at the next connection.
        self.refresh_forwarding();
        if wake {
            self.wake.notify_one();
        }
        Ok(())
    }

    fn update(&self, change: impl FnOnce(&mut Config)) -> Result<(), String> {
        self.store(change, true)
    }

    fn refresh_forwarding(&self) {
        let online = self.link.lock().unwrap().0 == Link::Online;
        self.forwarding
            .store(online && self.config().host_enabled, Ordering::Relaxed);
    }

    fn send(&self, up: Up) -> bool {
        self.send_via(None, up)
    }

    /// Sends only if `connection` is still the live one: an answer to a call
    /// that came in on a connection that has since ended belongs to nobody.
    fn send_on(&self, connection: u64, up: Up) -> bool {
        self.send_via(Some(connection), up)
    }

    fn send_via(&self, only: Option<u64>, up: Up) -> bool {
        let out = self.out.lock().unwrap();
        let Some(conn) = out.as_ref() else {
            return false;
        };
        if only.is_some_and(|id| id != conn.id) {
            return false;
        }
        match conn.tx.try_send(up) {
            Ok(()) => true,
            Err(TrySendError::Full(up)) => {
                // Terminal output is the one thing that may be lost: it is
                // read again from the terminal's snapshot. Anything else lost
                // would leave the other side wrong, so the connection starts over.
                let output = matches!(&up, Up::Event { name, .. } if name == "terminal:data");
                if !output {
                    conn.broken.notify_one();
                }
                false
            }
            Err(TrySendError::Closed(_)) => false,
        }
    }

    fn set_link(&self, link: Link, error: Option<String>) {
        *self.link.lock().unwrap() = (link, error);
        self.refresh_forwarding();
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
    forward_events(&app, &remote);
    let task_app = app.clone();
    tauri::async_runtime::spawn(async move { keep_connected(task_app, remote).await });
}

/// Whether the server's answer to a request to join is final. A refusal is;
/// being asked to wait (a timeout, too many requests) is not.
fn final_refusal(status: Option<u16>) -> bool {
    matches!(status, Some(400..=499)) && !matches!(status, Some(408 | 429))
}

/// Why a headless app could not join the server it was told to.
enum Enrolment {
    /// The server could not be reached or failed: try again later.
    Retry(String),
    /// The server said no. Asking again with the same words cannot help.
    Refused(String),
}

/// Headless: makes the settings match the environment, asking the server for a
/// token when there is none. An explicit `CONVOY_REMOTE_TOKEN` wins over a
/// saved one; otherwise a saved token for that server is kept, and only then a
/// one-time `CONVOY_REMOTE_CODE` or the server's `CONVOY_REMOTE_SECRET` is
/// spent. Blocking: it calls the server.
fn enroll_from_environment(remote: &Remote) -> Result<(), Enrolment> {
    let env = &remote.environment;
    let Some(url) = env.url.as_deref().map(base_url) else {
        return Ok(());
    };
    let name = env.name.clone().unwrap_or_else(hostname);
    let current = remote.config();
    let save = |change: &dyn Fn(&mut Config)| {
        remote
            .store(
                |config| {
                    change(config);
                    config.name = name.clone();
                    config.host_enabled = true;
                },
                false,
            )
            .map_err(Enrolment::Refused)
    };
    if let Some(token) = &env.token {
        if current.server_url == url && current.token == *token {
            return save(&|_| {});
        }
        return save(&|config| {
            config.server_url = url.clone();
            config.token = token.clone();
            config.device_id = String::new();
        });
    }
    if current.server_url == url
        && !current.token.is_empty()
        && !remote.reenroll.load(Ordering::Relaxed)
    {
        return save(&|_| {});
    }
    let code = env
        .code
        .as_deref()
        .map(str::trim)
        .filter(|code| *code != current.code_used);
    let (path, body) = match (code, &env.secret) {
        (Some(code), _) => (
            "api/pair",
            json!({"code": code, "name": name, "kind": "server"}),
        ),
        (_, Some(secret)) => (
            "api/bootstrap",
            json!({"secret": secret, "name": name, "kind": "server"}),
        ),
        _ => return Ok(()),
    };
    let (device_id, token) = enroll(&url, path, body).map_err(|(status, message)| {
        if final_refusal(status) {
            Enrolment::Refused(message)
        } else {
            Enrolment::Retry(message)
        }
    })?;
    remote.reenroll.store(false, Ordering::Relaxed);
    save(&|config| {
        config.server_url = url.clone();
        config.token = token.clone();
        config.device_id = device_id.clone();
        if let Some(code) = code {
            config.code_used = code.to_string();
        }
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
        // Headless: the environment says which server to join, and the server
        // may not be up yet, so asking for a token is part of trying again.
        if remote.headless && remote.environment.url.is_some() {
            let asking = remote.clone();
            let outcome =
                tauri::async_runtime::spawn_blocking(move || enroll_from_environment(&asking))
                    .await;
            match outcome {
                Ok(Err(Enrolment::Retry(error))) => {
                    eprintln!("convoy: could not join the server yet: {error}");
                    remote.set_link(Link::Offline, Some(error));
                    remote.changed(&app);
                    tokio::select! {
                        _ = tokio::time::sleep(delay) => {}
                        _ = remote.wake.notified() => { delay = FIRST_DELAY; continue; }
                    }
                    delay = (delay * 2).min(LONGEST_DELAY);
                    continue;
                }
                Ok(Err(Enrolment::Refused(error))) => {
                    eprintln!("convoy: the server refused this host: {error}");
                    remote.set_link(Link::Offline, Some(error));
                    remote.changed(&app);
                    remote.wake.notified().await;
                    delay = FIRST_DELAY;
                    continue;
                }
                _ => {}
            }
        }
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
                    // With the server's secret, or a pairing code not yet used, a
                    // headless host joins afresh; otherwise only a person
                    // connecting it again helps.
                    let spare_code = remote
                        .environment
                        .code
                        .as_deref()
                        .is_some_and(|code| code.trim() != remote.config().code_used);
                    if remote.headless && (remote.environment.secret.is_some() || spare_code) {
                        remote.reenroll.store(true, Ordering::Relaxed);
                    } else {
                        remote.changed(&app);
                        remote.wake.notified().await;
                        delay = FIRST_DELAY;
                        continue;
                    }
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
    let (tx, mut rx) = mpsc::channel::<Up>(OUTBOX);
    let frame = |up: &Up| Message::text(serde_json::to_string(up).expect("frames serialise"));
    write(&mut sink, frame(&hello(remote, config))).await?;
    let connection = remote.next_conn.fetch_add(1, Ordering::Relaxed);
    let broken = Arc::new(Notify::new());
    *remote.out.lock().unwrap() = Some(Conn {
        id: connection,
        tx,
        broken: broken.clone(),
    });

    let mut ping = tokio::time::interval(PING_EVERY);
    let mut heard = tokio::time::Instant::now();
    loop {
        tokio::select! {
            _ = remote.wake.notified() => return Ok(()),
            _ = broken.notified() => return Err("Too much was waiting to be sent".into()),
            _ = ping.tick() => {
                if heard.elapsed() > SILENCE_LIMIT {
                    return Err("The server stopped answering".into());
                }
                write(&mut sink, Message::Ping(Default::default())).await?;
            }
            Some(up) = rx.recv() => write(&mut sink, frame(&up)).await?,
            incoming = stream.next() => {
                if matches!(incoming, Some(Ok(_))) {
                    heard = tokio::time::Instant::now();
                }
                match incoming {
                    None => return Err("The server closed the connection".into()),
                    Some(Err(error)) => return Err(error.to_string()),
                    Some(Ok(Message::Close(_))) => return Err("The server closed the connection".into()),
                    Some(Ok(Message::Text(text))) => match serde_json::from_str::<Down>(text.as_str()) {
                        Ok(down) => {
                            if matches!(down, Down::Welcome { .. }) {
                                *welcomed = true;
                            }
                            handle(app, remote, connection, down);
                        }
                        Err(error) => eprintln!("convoy: remote frame not understood: {error}"),
                    },
                    Some(Ok(_)) => {}
                }
            }
        }
    }
}

/// One frame out, given up on if the peer does not take it.
async fn write<S>(sink: &mut S, message: Message) -> Result<(), String>
where
    S: futures_util::Sink<Message, Error = tokio_tungstenite::tungstenite::Error> + Unpin,
{
    match tokio::time::timeout(WRITE_LIMIT, sink.send(message)).await {
        Ok(sent) => sent.map_err(|e| e.to_string()),
        Err(_) => Err("The server did not take the data in time".into()),
    }
}

fn handle<R: Runtime>(app: &AppHandle<R>, remote: &Arc<Remote>, connection: u64, down: Down) {
    match down {
        Down::Welcome { device_id, .. } => {
            let _ = remote.store(|config| config.device_id = device_id, false);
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
                remote.send_on(
                    connection,
                    match answer {
                        Ok(value) => Up::ok(id, value),
                        Err(error) => Up::err(id, error),
                    },
                );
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

// ------------------------------------------------------------ host role ---

/// Runs a command a device asked for through the handler the window uses, as
/// if the window had called it.
pub(crate) async fn dispatch<R: Runtime>(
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
            "api/pair",
            json!({"code": code.trim(), "name": name, "kind": "desktop"}),
        )
        .map_err(|(_, message)| message)?,
        (_, Some(secret)) => enroll(
            &url,
            "api/bootstrap",
            json!({"secret": secret, "name": name, "kind": "desktop"}),
        )
        .map_err(|(_, message)| message)?,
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
            code_used: String::new(),
        };
    })?;
    remote.changed(&app);
    Ok(remote.status())
}

/// Asks the server for this device's token. The error carries the HTTP status
/// when the server answered, so a refusal can be told from an outage.
fn enroll(base: &str, path: &str, body: Value) -> Result<(String, String), (Option<u16>, String)> {
    let answer = call_status("POST", &format!("{base}/{path}"), None, Some(body))?;
    let field = |key: &str| {
        answer[key]
            .as_str()
            .map(str::to_string)
            .ok_or_else(|| (None, "The server's answer was not understood".to_string()))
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
    call_status(method, url, token, body).map_err(|(_, message)| message)
}

fn call_status(
    method: &str,
    url: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> Result<Value, (Option<u16>, String)> {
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
            let text = response.into_string().map_err(|e| (None, e.to_string()))?;
            Ok(serde_json::from_str(&text).unwrap_or(Value::Null))
        }
        Err(ureq::Error::Status(status, response)) => Err((
            Some(status),
            response
                .into_string()
                .ok()
                .and_then(|text| serde_json::from_str::<Value>(&text).ok())
                .and_then(|body| body["error"].as_str().map(str::to_string))
                .unwrap_or_else(|| format!("The server answered {status}")),
        )),
        Err(error) => Err((None, error.to_string())),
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

impl Remote {
    /// Whether this session's agent said its turn is over, or asks something.
    pub fn at_rest(&self, id: &str) -> bool {
        let states = self.agent_states.lock().unwrap();
        matches!(states.get(id).map(String::as_str), Some("done" | "waiting"))
    }
}

#[tauri::command]
pub fn remote_agent_states(remote: State<'_, Arc<Remote>>) -> HashMap<String, String> {
    remote.states()
}

impl Remote {
    /// What the window last said of each agent that is not idle.
    pub fn states(&self) -> HashMap<String, String> {
        self.agent_states.lock().unwrap().clone()
    }

    /// A supervisor tells the person, on every paired device.
    pub fn notify(&self, session: &convoy_core::model::Session, text: &str) -> Result<(), String> {
        if !self.forwarding.load(Ordering::Relaxed) {
            return Err("No device is connected to this Convoy.".into());
        }
        let sent = self.send(Up::Notify {
            kind: NotifyKind::Waiting,
            session_id: Some(session.id.clone()),
            project_id: Some(session.project_id.clone()),
            title: session.title.clone(),
            body: text.to_string(),
        });
        if sent {
            Ok(())
        } else {
            Err("The message did not leave: the connection to the relay is down.".into())
        }
    }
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
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let file = folder.path().join("remote.json");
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
    fn states_are_kept_for_devices_that_connect_later_and_idle_clears_them() {
        let app = tauri::test::mock_app();
        app.manage(Remote::new(false));
        remote_publish_state("s1".into(), "waiting".into(), app.state());
        remote_publish_state("s2".into(), "working".into(), app.state());
        let known = remote_agent_states(app.state());
        assert_eq!(known.get("s1").map(String::as_str), Some("waiting"));
        assert_eq!(known.get("s2").map(String::as_str), Some("working"));
        remote_publish_state("s1".into(), "idle".into(), app.state());
        let known = remote_agent_states(app.state());
        assert!(!known.contains_key("s1"), "idle is the absence of a state");
        assert_eq!(known.len(), 1);
    }

    #[test]
    fn the_environment_is_taken_out_of_the_process() {
        std::env::set_var("CONVOY_REMOTE_URL", "http://relay:8787");
        std::env::set_var("CONVOY_REMOTE_SECRET", "the-secret");
        std::env::set_var("CONVOY_REMOTE_TOKEN", "a-token");
        std::env::set_var("CONVOY_REMOTE_CODE", "ABCD1234");
        std::env::set_var("CONVOY_REMOTE_NAME", "box");
        std::env::set_var("CONVOY_REMOTE_OTHER", "x");
        let taken = take_environment();
        assert_eq!(taken.url.as_deref(), Some("http://relay:8787"));
        assert_eq!(taken.secret.as_deref(), Some("the-secret"));
        assert_eq!(taken.token.as_deref(), Some("a-token"));
        assert_eq!(taken.code.as_deref(), Some("ABCD1234"));
        assert_eq!(taken.name.as_deref(), Some("box"));
        assert!(
            std::env::vars().all(|(key, _)| !key.starts_with("CONVOY_REMOTE_")),
            "no CONVOY_REMOTE_* is left in the process"
        );
        #[cfg(unix)]
        {
            // What an agent or a setup command would see.
            let child = std::process::Command::new("env").output().unwrap();
            let seen = String::from_utf8_lossy(&child.stdout);
            assert!(!seen.contains("CONVOY_REMOTE_"), "{seen}");
            assert!(!seen.contains("the-secret"));
        }
    }

    #[test]
    fn turning_hosting_off_stops_forwarding_at_once() {
        let folder = tempfile::tempdir().unwrap();
        let remote = Remote::new(false);
        remote.load(folder.path().to_path_buf());
        remote.update(|config| config.host_enabled = true).unwrap();
        remote.set_link(Link::Online, None);
        assert!(remote.forwarding.load(Ordering::Relaxed));
        remote.update(|config| config.host_enabled = false).unwrap();
        assert!(!remote.forwarding.load(Ordering::Relaxed));
    }

    #[test]
    fn a_setting_that_cannot_be_written_is_not_used() {
        let folder = tempfile::tempdir().unwrap();
        // A file where the folder should be: writing under it fails.
        let blocker = folder.path().join("blocked");
        std::fs::write(&blocker, "").unwrap();
        let remote = Remote::new(false);
        remote.load(blocker);
        let kept = remote.config();
        assert!(remote.update(|config| config.token = "new".into()).is_err());
        assert_eq!(
            remote.config(),
            kept,
            "memory follows the file, not the other way round"
        );
    }

    fn connected(remote: &Remote, id: u64, room: usize) -> (mpsc::Receiver<Up>, Arc<Notify>) {
        let (tx, rx) = mpsc::channel(room);
        let broken = Arc::new(Notify::new());
        *remote.out.lock().unwrap() = Some(Conn {
            id,
            tx,
            broken: broken.clone(),
        });
        (rx, broken)
    }

    fn event(name: &str) -> Up {
        Up::Event {
            name: name.into(),
            payload: json!({}),
        }
    }

    #[test]
    fn an_answer_goes_only_to_the_connection_its_call_came_on() {
        let remote = Remote::new(true);
        let (mut rx, _) = connected(&remote, 2, 8);
        assert!(
            !remote.send_on(1, Up::ok("7".into(), json!(1))),
            "the old connection is gone"
        );
        assert!(rx.try_recv().is_err(), "nothing was sent on the new one");
        assert!(remote.send_on(2, Up::ok("7".into(), json!(1))));
        assert!(rx.try_recv().is_ok());
    }

    #[test]
    fn a_full_outbox_drops_terminal_output_and_restarts_the_connection_for_the_rest() {
        let remote = Remote::new(true);
        let (_rx, broken) = connected(&remote, 1, 1);
        assert!(remote.send(event("session:changed")));
        // Full now. Output is let go; the connection is left alone.
        assert!(!remote.send(event("terminal:data")));
        let notified = |broken: &Arc<Notify>| {
            tauri::async_runtime::block_on(async {
                tokio::time::timeout(Duration::from_millis(100), broken.notified())
                    .await
                    .is_ok()
            })
        };
        assert!(
            !notified(&broken),
            "losing output does not end the connection"
        );
        // Anything else that cannot be queued does.
        assert!(!remote.send(event("agent:state")));
        assert!(notified(&broken));
    }

    /// A one-request HTTP server: records the request and answers as told.
    fn server(status: &str, body: &str) -> (String, std::thread::JoinHandle<String>) {
        use std::io::{BufRead, BufReader, Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let (status, body) = (status.to_string(), body.to_string());
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut request = String::new();
            let mut length = 0;
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    length = value.trim().parse().unwrap();
                }
                let end = line == "\r\n";
                request.push_str(&line);
                if end {
                    break;
                }
            }
            let mut sent = vec![0; length];
            reader.read_exact(&mut sent).unwrap();
            request.push_str(&String::from_utf8_lossy(&sent));
            write!(
                stream,
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
            request
        });
        (url, handle)
    }

    fn headless(
        url: &str,
        change: impl FnOnce(&mut Environment),
    ) -> (Arc<Remote>, tempfile::TempDir) {
        let folder = tempfile::tempdir().unwrap();
        let mut environment = Environment {
            url: Some(url.to_string()),
            name: Some("box".into()),
            ..Environment::default()
        };
        change(&mut environment);
        let remote = Remote::with_environment(true, environment);
        remote.load(folder.path().to_path_buf());
        (remote, folder)
    }

    #[test]
    fn a_pairing_code_makes_a_server_host() {
        let (url, request) = server("200 OK", r#"{"device_id":"d1","token":"t1"}"#);
        let (remote, _folder) = headless(&url, |env| env.code = Some("abcd1234".into()));
        assert!(enroll_from_environment(&remote).is_ok());
        let config = remote.config();
        assert_eq!(
            (config.token.as_str(), config.device_id.as_str()),
            ("t1", "d1")
        );
        assert!(config.host_enabled);
        let request = request.join().unwrap();
        assert!(request.starts_with("POST /api/pair"), "{request}");
        assert!(request.contains(r#""kind":"server""#) && request.contains("abcd1234"));
        // A token already saved for that server is kept; nothing is asked again.
        assert!(enroll_from_environment(&remote).is_ok());
        assert_eq!(remote.config().token, "t1");
    }

    #[test]
    fn only_a_final_answer_stops_the_asking() {
        for status in [400, 401, 403, 404, 410] {
            assert!(final_refusal(Some(status)), "{status}");
        }
        for status in [408, 429, 500, 502, 503] {
            assert!(!final_refusal(Some(status)), "{status}");
        }
        assert!(!final_refusal(None));
    }

    #[test]
    fn a_server_that_says_to_wait_is_asked_again() {
        let (url, _request) = server("429 Too Many Requests", r#"{"error":"Try again later"}"#);
        let (remote, _folder) = headless(&url, |env| env.code = Some("abcd1234".into()));
        assert!(matches!(
            enroll_from_environment(&remote),
            Err(Enrolment::Retry(_))
        ));
        assert!(remote.config().token.is_empty());
        assert!(
            remote.config().code_used.is_empty(),
            "a code that was not accepted is not spent"
        );
    }

    #[test]
    fn a_new_code_replaces_a_token_the_server_signed_out_and_is_used_once() {
        let (url, request) = server("200 OK", r#"{"device_id":"d2","token":"t2"}"#);
        let (remote, _folder) = headless(&url, |env| env.code = Some("fresh123".into()));
        remote
            .update(|config| {
                config.server_url = url.clone();
                config.token = "revoked".into();
                config.device_id = "d1".into();
                config.code_used = "old-code".into();
            })
            .unwrap();
        // Joined with the saved token as long as the server takes it.
        assert!(enroll_from_environment(&remote).is_ok());
        assert_eq!(remote.config().token, "revoked");
        // Signed out: the code that was not yet used is tried.
        remote.reenroll.store(true, Ordering::Relaxed);
        assert!(enroll_from_environment(&remote).is_ok());
        let config = remote.config();
        assert_eq!(
            (config.token.as_str(), config.code_used.as_str()),
            ("t2", "fresh123")
        );
        assert!(request.join().unwrap().contains("fresh123"));
        // Signed out again with the same code in the environment: nothing to
        // try, and no request is made (the server above answered only once).
        remote.reenroll.store(true, Ordering::Relaxed);
        assert!(enroll_from_environment(&remote).is_ok());
        assert_eq!(remote.config().token, "t2");
    }

    #[test]
    fn a_server_that_is_not_up_yet_is_tried_again() {
        // Nothing listens here.
        let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", closed.local_addr().unwrap());
        drop(closed);
        let (remote, _folder) = headless(&url, |env| env.secret = Some("s".into()));
        assert!(matches!(
            enroll_from_environment(&remote),
            Err(Enrolment::Retry(_))
        ));
        assert!(remote.config().token.is_empty());
    }

    #[test]
    fn a_refused_code_is_an_error_to_read_not_a_reason_to_retry() {
        let (url, _request) = server("400 Bad Request", r#"{"error":"Invalid or expired code"}"#);
        let (remote, _folder) = headless(&url, |env| env.code = Some("old".into()));
        match enroll_from_environment(&remote) {
            Err(Enrolment::Refused(message)) => assert_eq!(message, "Invalid or expired code"),
            other => panic!("{:?}", other.err().map(|_| "not refused")),
        }
    }

    #[test]
    fn a_token_given_outright_beats_the_saved_one() {
        let (remote, _folder) = headless("http://relay:8787", |env| env.token = Some("new".into()));
        remote
            .update(|config| {
                config.server_url = "http://relay:8787".into();
                config.token = "old".into();
                config.device_id = "d-old".into();
            })
            .unwrap();
        assert!(enroll_from_environment(&remote).is_ok());
        let config = remote.config();
        assert_eq!(config.token, "new");
        assert!(
            config.device_id.is_empty(),
            "the old id belonged to the old token"
        );
        assert!(config.host_enabled);
    }
}
