//! Chat sessions: the agent on JSON pipes rather than in a pty.
//!
//! The protocol lives in `convoy_core::chat`; this runs the process. One
//! thread reads stdout and hands each line to the session's driver, which
//! says what to show and what to write back. Another keeps the end of stderr,
//! which is the only explanation an agent that dies at once leaves. A third
//! waits for the exit and reports it exactly as a terminal's is reported, so
//! the queue, review and exit rules cannot tell the two apart.

use convoy_core::chat::{ChatEvent, Decision, Driver, Image, PendingApprovals};
use convoy_core::session::{mark_started, plan_chat_launch_with, ChatPlan};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{ChildStdin, Command, Stdio};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

use crate::commands::Workspace;
use crate::pty::{Ended, Terminals};

/// How long a stop waits before it insists, as a terminal's does.
const GRACE: Duration = Duration::from_millis(1500);
/// How long an ACP agent has to open its session. An agent that does not
/// speak ACP — an older version without the command — never answers, and
/// would otherwise leave the chat waiting for ever.
const ACP_HANDSHAKE: Duration = Duration::from_secs(120);
/// How much of stderr is kept for an early death's explanation.
const STDERR_TAIL: usize = 4_000;

/// Where a chat's events and its ending go. Implemented by the window; the
/// tests implement it with a channel.
pub trait ChatSink: Send + Sync + 'static {
    fn event(&self, id: &str, event: &ChatEvent);
    fn ended(&self, id: &str, how: Ended);
}

/// Everything needed to start one chat.
pub struct ChatLaunch<'a> {
    pub id: &'a str,
    pub program: &'a str,
    pub args: &'a [String],
    pub cwd: &'a std::path::Path,
    /// The complete environment, as for a terminal.
    pub env: &'a [(String, String)],
    pub driver: Driver,
}

/// The parts of a running chat the reader thread and the commands share.
struct Handle {
    stdin: Mutex<Option<ChildStdin>>,
    driver: Mutex<Driver>,
    sink: Arc<dyn ChatSink>,
    /// What the agent is waiting on, for a window that was not listening.
    pending: Mutex<PendingApprovals>,
}

impl Handle {
    fn write(&self, lines: &[String]) -> Result<(), String> {
        if lines.is_empty() {
            return Ok(());
        }
        let mut stdin = self.stdin.lock().map_err(|_| "Chat unavailable.")?;
        let Some(stdin) = stdin.as_mut() else {
            return Err("The agent is stopping.".into());
        };
        for line in lines {
            stdin
                .write_all(line.as_bytes())
                .and_then(|_| stdin.write_all(b"\n"))
                .map_err(|error| format!("The agent stopped reading: {error}"))?;
        }
        stdin.flush().map_err(|error| error.to_string())
    }

    /// Every event goes through here, so the waiting approvals can never
    /// disagree with what the window was told.
    fn emit(&self, id: &str, events: &[ChatEvent]) {
        if let Ok(mut pending) = self.pending.lock() {
            let now = now_ms();
            for event in events {
                pending.observe(event, now);
            }
        }
        for event in events {
            self.sink.event(id, event);
        }
    }
}

struct Chat {
    handle: Arc<Handle>,
    pid: u32,
    stopping: bool,
    hibernating: bool,
}

/// Every running chat, by session id.
#[derive(Default)]
pub struct Chats {
    sessions: Mutex<HashMap<String, Chat>>,
    /// Ids being started, claimed before the agent's process exists and
    /// released once it is registered, so two starts of one id at once (commands
    /// from several devices) cannot both run an agent.
    starting: Mutex<HashSet<String>>,
    /// The last list of models each session's agent reported, kept after it
    /// stops so a window opened later can offer them.
    models: Mutex<HashMap<String, ChatEvent>>,
}

/// An id claimed for a start. Dropping it lets the id be started again.
struct Starting<'a> {
    chats: &'a Chats,
    id: String,
}

impl Drop for Starting<'_> {
    fn drop(&mut self) {
        if let Ok(mut starting) = self.chats.starting.lock() {
            starting.remove(&self.id);
        }
    }
}

impl Chats {
    pub fn new() -> Self {
        Self::default()
    }

    /// Claims `id` for a start, failing if it runs or is being started. Checked
    /// and claimed under one lock.
    fn claim(&self, id: &str) -> Result<Starting<'_>, String> {
        let sessions = self.sessions.lock().map_err(|_| "Chat unavailable.")?;
        let mut starting = self.starting.lock().map_err(|_| "Chat unavailable.")?;
        if sessions.contains_key(id) || !starting.insert(id.to_string()) {
            return Err("This session is already running.".into());
        }
        Ok(Starting {
            chats: self,
            id: id.to_string(),
        })
    }

    pub fn running(&self, id: &str) -> bool {
        self.sessions
            .lock()
            .is_ok_and(|sessions| sessions.contains_key(id))
    }

    pub fn ids(&self) -> Vec<String> {
        self.sessions
            .lock()
            .map(|sessions| sessions.keys().cloned().collect())
            .unwrap_or_default()
    }

    fn handle(&self, id: &str) -> Result<Arc<Handle>, String> {
        let sessions = self.sessions.lock().map_err(|_| "Chat unavailable.")?;
        sessions
            .get(id)
            .map(|chat| Arc::clone(&chat.handle))
            .ok_or_else(|| "Start or resume the target session first.".to_string())
    }

    /// Starts the agent and the threads around it. Returns its process id.
    pub fn start(
        self: &Arc<Self>,
        sink: Arc<dyn ChatSink>,
        launch: ChatLaunch<'_>,
    ) -> Result<u32, String> {
        let ChatLaunch {
            id,
            program,
            args,
            cwd,
            env,
            driver,
        } = launch;
        let _claimed = self.claim(id)?;

        let mut command = Command::new(program);
        command
            .args(args)
            .current_dir(cwd)
            // Replaced rather than extended, as for a terminal: the agent must
            // not inherit this process's own conversation markers.
            .env_clear()
            .envs(env.iter().map(|(key, value)| (key, value)))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(unix)]
        {
            // Its own process group, so a stop reaches the tools it started.
            use std::os::unix::process::CommandExt;
            command.process_group(0);
        }
        #[cfg(windows)]
        {
            // A windowed program starting a console one would flash a console
            // window up and take the focus with it.
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = command
            .spawn()
            .map_err(|error| format!("The agent could not start: {error}"))?;
        let pid = child.id();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();

        let handle = Arc::new(Handle {
            stdin: Mutex::new(child.stdin.take()),
            driver: Mutex::new(driver),
            sink: Arc::clone(&sink),
            pending: Mutex::new(PendingApprovals::default()),
        });
        // Registered before any thread runs, so even an instant exit finds it.
        if let Ok(mut sessions) = self.sessions.lock() {
            sessions.insert(
                id.to_string(),
                Chat {
                    handle: Arc::clone(&handle),
                    pid,
                    stopping: false,
                    hibernating: false,
                },
            );
        }

        let first = handle
            .driver
            .lock()
            .map(|mut driver| driver.start())
            .unwrap_or_default();
        // A failed write means the process is already gone; the exit says why.
        let _ = handle.write(&first);

        let acp = handle
            .driver
            .lock()
            .map(|driver| matches!(*driver, Driver::Acp(_)))
            .unwrap_or(false);
        if acp {
            let chats = Arc::clone(self);
            let handle = Arc::clone(&handle);
            let id = id.to_string();
            std::thread::spawn(move || {
                std::thread::sleep(ACP_HANDSHAKE);
                // Still this very process, and still not answering.
                let same = chats
                    .sessions
                    .lock()
                    .map(|sessions| {
                        sessions
                            .get(&id)
                            .is_some_and(|chat| Arc::ptr_eq(&chat.handle, &handle))
                    })
                    .unwrap_or(false);
                let silent = handle
                    .driver
                    .lock()
                    .map(|driver| !driver.ready())
                    .unwrap_or(false);
                if same && silent {
                    handle.emit(
                        &id,
                        &[ChatEvent::Error {
                            message: "The agent did not answer as an ACP agent within two minutes. Update it, or check its command in Settings → Agents.".into(),
                        }],
                    );
                    chats.stop(&id);
                }
            });
        }

        let (read_done, reading) = mpsc::channel::<()>();
        if let Some(stdout) = stdout {
            let handle = Arc::clone(&handle);
            let chats = Arc::clone(self);
            let id = id.to_string();
            std::thread::spawn(move || {
                let mut reader = BufReader::new(stdout);
                let mut raw = Vec::new();
                loop {
                    raw.clear();
                    match reader.read_until(b'\n', &mut raw) {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {}
                    }
                    let line = String::from_utf8_lossy(&raw);
                    // A login shell may print its own greeting first, and not
                    // always a whole line of it: iTerm2's shell integration
                    // leaves escape codes right before the agent's first `{`.
                    let Some(json) = line.find('{') else {
                        continue;
                    };
                    let line = &line[json..];
                    let (events, replies) = match handle.driver.lock() {
                        Ok(mut driver) => {
                            let events = driver.feed(line);
                            (events, driver.take_outgoing())
                        }
                        Err(_) => break,
                    };
                    let _ = handle.write(&replies);
                    if let Some(listed) = events
                        .iter()
                        .rev()
                        .find(|event| matches!(event, ChatEvent::Models { .. }))
                    {
                        chats.remember_models(&id, listed.clone());
                    }
                    handle.emit(&id, &events);
                }
                let _ = read_done.send(());
            });
        } else {
            let _ = read_done.send(());
        }

        let errors = Arc::new(Mutex::new(String::new()));
        // Closes when stderr has been read to its end.
        let (errors_done, errors_read) = mpsc::channel::<()>();
        if let Some(mut stderr) = stderr {
            let errors = Arc::clone(&errors);
            std::thread::spawn(move || {
                let _done = errors_done;
                let mut buffer = [0u8; 4096];
                loop {
                    match stderr.read(&mut buffer) {
                        Ok(0) | Err(_) => break,
                        Ok(read) => {
                            let Ok(mut errors) = errors.lock() else { break };
                            errors.push_str(&String::from_utf8_lossy(&buffer[..read]));
                            if errors.len() > STDERR_TAIL * 2 {
                                let tail =
                                    convoy_core::json::tail(&errors, STDERR_TAIL).to_string();
                                *errors = tail;
                            }
                        }
                    }
                }
            });
        }

        let chats = Arc::clone(self);
        let id = id.to_string();
        std::thread::spawn(move || {
            let code = child.wait().map(|status| exit_code(&status)).unwrap_or(1);
            // What the agent printed last, and why it died, is still worth
            // showing. A tool it left running may hold the pipes open, so
            // this is not waited out.
            let deadline = std::time::Instant::now() + Duration::from_secs(2);
            let _ = reading.recv_timeout(Duration::from_secs(2));
            let _ = errors_read
                .recv_timeout(deadline.saturating_duration_since(std::time::Instant::now()));
            let how = chats.take(&id, code);
            let ready = handle
                .driver
                .lock()
                .map(|driver| driver.ready())
                .unwrap_or(true);
            if let Ended::Exited(code) = how {
                if code != 0 || !ready {
                    let said = errors
                        .lock()
                        .map(|errors| convoy_core::chat::event::clip_tail(errors.trim(), 2_000))
                        .unwrap_or_default();
                    let message = if said.is_empty() {
                        format!("The agent exited with code {code}.")
                    } else {
                        format!("The agent exited with code {code}:\n{said}")
                    };
                    sink.event(&id, &ChatEvent::Error { message });
                }
            }
            sink.ended(&id, how);
        });

        Ok(pid)
    }

    /// Every running chat's waiting approvals, oldest first.
    pub fn approvals(&self) -> Vec<WaitingApproval> {
        let handles: Vec<(String, Arc<Handle>)> = match self.sessions.lock() {
            Ok(sessions) => sessions
                .iter()
                .map(|(id, chat)| (id.clone(), Arc::clone(&chat.handle)))
                .collect(),
            Err(_) => return Vec::new(),
        };
        let mut list: Vec<WaitingApproval> = handles
            .into_iter()
            .filter_map(|(id, handle)| {
                let pending = handle.pending.lock().ok()?;
                Some(
                    pending
                        .list()
                        .iter()
                        .map(|item| WaitingApproval {
                            id: id.clone(),
                            at: item.at,
                            event: item.event.clone(),
                        })
                        .collect::<Vec<_>>(),
                )
            })
            .flatten()
            .collect();
        list.sort_by_key(|item| item.at);
        list
    }

    /// Removes the chat and says how it ended. Nothing it asked can be
    /// answered any more.
    fn take(&self, id: &str, code: i32) -> Ended {
        let chat = self
            .sessions
            .lock()
            .ok()
            .and_then(|mut sessions| sessions.remove(id));
        if let Some(chat) = &chat {
            if let Ok(mut pending) = chat.handle.pending.lock() {
                pending.clear();
            }
        }
        match chat {
            Some(chat) if chat.hibernating => Ended::Hibernated,
            Some(chat) if chat.stopping => Ended::Stopped,
            _ => Ended::Exited(code),
        }
    }

    /// Sends a user turn, showing it and the working state first. An agent at
    /// work reads it as it goes.
    pub fn send(&self, id: &str, text: &str, images: &[Image]) -> Result<(), String> {
        self.deliver(id, text, images, false)
    }

    /// `now` stops what the agent is doing for it.
    fn deliver(&self, id: &str, text: &str, images: &[Image], now: bool) -> Result<(), String> {
        let handle = self.handle(id)?;
        let mut driver = handle.driver.lock().map_err(|_| "Chat unavailable.")?;
        let (lines, events) = if now {
            driver.send_now(text, images)
        } else {
            driver.send(text, images)
        };
        drop(driver);
        handle.emit(id, &events);
        handle.write(&lines)
    }

    pub fn answer(&self, id: &str, request: &str, decision: Decision) -> Result<(), String> {
        let handle = self.handle(id)?;
        let (line, resolved) = handle
            .driver
            .lock()
            .map_err(|_| "Chat unavailable.")?
            .answer(request, decision)
            .map_err(|error| error.to_string())?;
        handle.write(&[line])?;
        handle.emit(id, &[resolved]);
        Ok(())
    }

    fn remember_models(&self, id: &str, event: ChatEvent) {
        if let Ok(mut models) = self.models.lock() {
            models.insert(id.to_string(), event);
        }
    }

    /// The last list of models the session's agent reported, if any.
    pub fn models(&self, id: &str) -> Option<ChatEvent> {
        self.models.lock().ok()?.get(id).cloned()
    }

    /// Switches a running chat's model. Nothing to do when none runs: the
    /// next launch reads the session.
    pub fn set_model(&self, id: &str, model: Option<&str>) -> Result<(), String> {
        let Ok(handle) = self.handle(id) else {
            return Ok(());
        };
        let lines = handle
            .driver
            .lock()
            .map_err(|_| "Chat unavailable.")?
            .set_model(model);
        handle.write(&lines)
    }

    /// Switches a running chat's effort level, as [`Chats::set_model`].
    pub fn set_effort(&self, id: &str, effort: Option<&str>) -> Result<(), String> {
        let Ok(handle) = self.handle(id) else {
            return Ok(());
        };
        let lines = handle
            .driver
            .lock()
            .map_err(|_| "Chat unavailable.")?
            .set_effort(effort);
        handle.write(&lines)
    }

    /// Tells an open chat what it may do without asking.
    pub fn set_permission_mode(&self, id: &str, mode: &str) -> Result<(), String> {
        let Ok(handle) = self.handle(id) else {
            return Ok(());
        };
        let lines = handle
            .driver
            .lock()
            .map_err(|_| "Chat unavailable.")?
            .set_permission_mode(mode);
        handle.write(&lines)
    }

    /// Stops the current turn; the process stays for the next one.
    pub fn interrupt(&self, id: &str) -> Result<(), String> {
        let handle = self.handle(id)?;
        let lines = handle
            .driver
            .lock()
            .map_err(|_| "Chat unavailable.")?
            .interrupt();
        handle.write(&lines)
    }

    /// Stopping after an idle period since a finished turn. The process ends
    /// the same way; the bookkeeping does not.
    pub fn hibernate(self: &Arc<Self>, id: &str) {
        if let Ok(mut sessions) = self.sessions.lock() {
            if let Some(chat) = sessions.get_mut(id) {
                chat.hibernating = true;
            }
        }
        self.stop(id);
    }

    /// Closes stdin and asks the process group to end, then insists after
    /// a grace period, as a terminal stop does.
    pub fn stop(self: &Arc<Self>, id: &str) {
        let (handle, pid) = {
            let Ok(mut sessions) = self.sessions.lock() else {
                return;
            };
            let Some(chat) = sessions.get_mut(id) else {
                return;
            };
            if chat.stopping {
                return;
            }
            chat.stopping = true;
            (Arc::clone(&chat.handle), chat.pid)
        };
        // End of input is how both agents are told the conversation is over.
        // Not waited for: an agent that stopped reading holds it for ever.
        if let Ok(mut stdin) = handle.stdin.try_lock() {
            stdin.take();
        }
        ask_to_stop(pid);
        let chats = Arc::clone(self);
        let id = id.to_string();
        std::thread::spawn(move || {
            std::thread::sleep(GRACE);
            if chats.running(&id) {
                insist(pid);
            }
        });
    }
}

/// One approval a running chat waits on, as `chat_approvals` returns it.
#[derive(Debug, Clone, Serialize)]
pub struct WaitingApproval {
    /// The Convoy session.
    pub id: String,
    /// When it arrived, in milliseconds since the Unix epoch.
    pub at: u64,
    /// The `approval` event the window was sent.
    pub event: ChatEvent,
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(unix)]
fn exit_code(status: &std::process::ExitStatus) -> i32 {
    use std::os::unix::process::ExitStatusExt;
    status
        .code()
        .or_else(|| status.signal().map(|signal| 128 + signal))
        .unwrap_or(1)
}

#[cfg(not(unix))]
fn exit_code(status: &std::process::ExitStatus) -> i32 {
    status.code().unwrap_or(1)
}

#[cfg(unix)]
fn ask_to_stop(pid: u32) {
    // The whole group: the agent's own children go with it.
    unsafe {
        libc::killpg(pid as i32, libc::SIGTERM);
    }
}

/// Windows has no process groups to signal; closed input is the polite half.
#[cfg(not(unix))]
fn ask_to_stop(_pid: u32) {}

#[cfg(unix)]
fn insist(pid: u32) {
    unsafe {
        libc::killpg(pid as i32, libc::SIGKILL);
    }
}

#[cfg(windows)]
fn insist(pid: u32) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let _ = Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .status();
}

/// Sessions with an agent process of either kind. One process per session:
/// a session runs in its terminal or in its chat, never both.
pub fn running_ids(terminals: &Terminals, chats: &Chats) -> Vec<String> {
    let mut ids = terminals.ids();
    ids.extend(chats.ids());
    ids
}

pub fn is_running(terminals: &Terminals, chats: &Chats, id: &str) -> bool {
    terminals.running(id) || chats.running(id)
}

// ---------------------------------------------------------------------------
// The window.
// ---------------------------------------------------------------------------

#[derive(Clone, Serialize)]
pub struct Payload<'a> {
    pub id: &'a str,
    pub event: &'a ChatEvent,
}

/// The window's end of one chat: events out, and the facts Convoy keeps —
/// the Codex thread id and a pull request link. The saved output is the
/// window's own snapshot of the chat, as for a terminal, so none is written
/// here to compete with it.
struct Window<R: Runtime> {
    app: AppHandle<R>,
    pull_request: Mutex<Option<String>>,
    /// For an ACP agent, the folder Convoy keeps its chats in: nobody else
    /// writes them down. Streamed pieces wait in `unsaved` until the message
    /// they belong to is followed by something else.
    acp_record: Option<std::path::PathBuf>,
    unsaved: Mutex<Vec<ChatEvent>>,
}

impl<R: Runtime> Window<R> {
    fn new(app: &AppHandle<R>) -> Self {
        Window {
            app: app.clone(),
            pull_request: Mutex::new(None),
            acp_record: None,
            unsaved: Mutex::new(Vec::new()),
        }
    }

    fn recording(mut self, folder: Option<std::path::PathBuf>) -> Self {
        self.acp_record = folder;
        self
    }

    /// Adds an event to an ACP chat's record; streamed text is written once
    /// something else follows it.
    fn keep(&self, id: &str, event: Option<&ChatEvent>) {
        let Some(folder) = &self.acp_record else {
            return;
        };
        let Ok(mut unsaved) = self.unsaved.lock() else {
            return;
        };
        if let Some(event) = event {
            unsaved.push(event.clone());
            if matches!(event, ChatEvent::Text { .. } | ChatEvent::Thinking { .. }) {
                return;
            }
        }
        let events = std::mem::take(&mut *unsaved);
        if let Err(error) = convoy_core::chat::history::record(folder, id, &events) {
            eprintln!("convoy: could not save the chat of {id}: {error}");
        }
    }

    /// Adds an ACP turn's tokens to its agent's usage ledger, under the model
    /// the agent says is current, else the one the session asked for.
    fn count(&self, id: &str, usage: &convoy_core::chat::event::Usage, workspace: &Workspace) {
        let found = workspace.act(|core| {
            let session = core
                .state()
                .sessions
                .iter()
                .find(|session| session.id == id)
                .cloned();
            let directory = convoy_core::session::directory_for(core, id).ok();
            Ok(session.map(|session| (session.acp_agent, session.model, directory)))
        });
        let Ok(Some((Some(acp_agent), chosen, directory))) = found else {
            return;
        };
        let current = self
            .app
            .try_state::<Arc<Chats>>()
            .and_then(|chats| chats.models(id))
            .and_then(|event| match event {
                ChatEvent::Models { models, model, .. } => {
                    model.or_else(|| models.into_iter().find(|m| m.is_default).map(|m| m.id))
                }
                _ => None,
            });
        let entry = convoy_core::usage::ledger::Entry {
            at: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|value| value.as_secs() as i64)
                .unwrap_or(0),
            model: current.or(chosen).unwrap_or_default(),
            cwd: directory
                .map(|path| path.to_string_lossy().into_owned())
                .unwrap_or_default(),
            input: usage.input,
            output: usage.output,
            cache_read: usage.cache_read,
            cache_write: usage.cache_write,
        };
        if let Err(error) =
            convoy_core::usage::ledger::append(&workspace.storage.acp_usage(), &acp_agent, &entry)
        {
            eprintln!("convoy: could not count the tokens of {id}: {error}");
        }
    }

    fn record(&self, id: &str, event: &ChatEvent) {
        let Some(workspace) = self.app.try_state::<Workspace>() else {
            return;
        };
        let mut changed = false;
        match event {
            ChatEvent::Session { provider_id } => {
                changed |= workspace
                    .act(|core| convoy_core::session::record_provider_id(core, id, provider_id))
                    .unwrap_or(false);
            }
            // An ACP agent keeps no transcript the Usage page can read, so
            // its turns are written down here.
            ChatEvent::TurnEnded { usage, .. } if self.acp_record.is_some() => {
                self.count(id, usage, &workspace);
            }
            ChatEvent::TextDone { text, .. } | ChatEvent::ToolResult { output: text, .. }
                if text.contains("/pull/")
                    || text.contains("/merge_requests/")
                    || text.contains("/pulls/")
                    || text.contains("/pull-requests/") =>
            {
                if let Some(url) = convoy_core::session::pull_request_url(text) {
                    let Ok(mut known) = self.pull_request.lock() else {
                        return;
                    };
                    if known.as_deref() != Some(url.as_str()) {
                        *known = Some(url.clone());
                        changed |= workspace
                            .act(|core| convoy_core::session::record_pull_request(core, id, &url))
                            .unwrap_or(false);
                    }
                }
            }
            _ => {}
        }
        if changed {
            let _ = self.app.emit("session:changed", id.to_string());
        }
    }
}

impl<R: Runtime> ChatSink for Window<R> {
    fn event(&self, id: &str, event: &ChatEvent) {
        let _ = self.app.emit("chat:event", Payload { id, event });
        self.keep(id, Some(event));
        self.record(id, event);
        crate::helpers::chat_event(&self.app, id, event);
        crate::automations::chat_event(&self.app, id, event);
    }

    fn ended(&self, id: &str, how: Ended) {
        self.keep(id, None);
        crate::pty::report_exit(&self.app, id, how);
    }
}

/// Starts a session's agent in chat mode, resuming when it has run before.
/// The same checks and preparation as a terminal start.
pub fn start_chat<R: Runtime>(
    app: &AppHandle<R>,
    id: &str,
    workspace: &Workspace,
    terminals: &Terminals,
    chats: &Arc<Chats>,
) -> Result<(), String> {
    if chats.running(id) {
        return Ok(());
    }
    // Reserved before anything is prepared, as for a terminal.
    let _reserved = terminals.reserve(id)?;
    if chats.running(id) {
        return Ok(());
    }
    if terminals.running(id) {
        return Err("This session is running in the terminal. Stop it first.".into());
    }
    let executable = std::env::current_exe().map_err(|error| error.to_string())?;
    let storage = workspace.storage.clone();
    // A manager is told how to start helpers, with a secret of its own.
    let helpers = app.try_state::<crate::helpers::Helpers>();
    let manager = helpers
        .as_ref()
        .and_then(|helpers| helpers.launch_for(workspace, id));
    let planned = workspace
        .act(|core| plan_chat_launch_with(core, &storage, id, &executable, manager.as_ref()));
    let ChatPlan {
        launch,
        driver,
        first_prompt,
    } = match planned {
        Ok(plan) => plan,
        Err(error) => {
            if let Some(helpers) = &helpers {
                helpers.revoke(id);
            }
            return Err(error);
        }
    };

    let env: Vec<(String, String)> = launch.env.clone().into_iter().collect();
    #[allow(unused_mut)]
    let (mut program, mut args) = (launch.spec.file.clone(), launch.spec.args.clone());
    #[cfg(test)]
    if let Some(fake) = app.try_state::<FakeAgent>() {
        if let Ok(fake) = fake.0.lock() {
            (program, args) = fake.clone();
        }
    }
    let record = matches!(driver, Driver::Acp(_)).then(|| storage.acp_chats());
    if let Err(error) = chats.start(
        Arc::new(Window::new(app).recording(record)),
        ChatLaunch {
            id,
            program: &program,
            args: &args,
            cwd: &launch.directory,
            env: &env,
            driver,
        },
    ) {
        if let Some(helpers) = &helpers {
            helpers.revoke(id);
        }
        return Err(error);
    }

    // Recorded only once the process exists, and stopped if recording fails:
    // an agent the workspace does not know about would be invisible.
    if let Err(error) = workspace.act(|core| mark_started(core, &launch)) {
        chats.stop(id);
        return Err(error);
    }
    if let Some(prompt) = first_prompt {
        chats.send(id, &prompt, &[])?;
    }
    Ok(())
}

/// A stand-in for the agent a chat launch would run, for tests that go
/// through [`start_chat`] itself.
#[cfg(test)]
#[derive(Default)]
pub struct FakeAgent(pub Mutex<(String, Vec<String>)>);

#[tauri::command]
pub fn chat_start(
    app: AppHandle,
    id: String,
    workspace: State<'_, Workspace>,
    terminals: State<'_, Arc<Terminals>>,
    chats: State<'_, Arc<Chats>>,
) -> Result<(), String> {
    start_chat(&app, &id, &workspace, &terminals, &chats)
}

/// The conversation so far, from the agent's own transcript. Read off the
/// main thread: a long conversation is megabytes of JSON.
#[tauri::command]
pub async fn chat_history(
    id: String,
    workspace: State<'_, Workspace>,
) -> Result<Vec<ChatEvent>, String> {
    let storage = workspace.storage.clone();
    let source = workspace.act(|core| convoy_core::chat::history::source(core, &storage, &id))?;
    let Some(source) = source else {
        return Ok(Vec::new());
    };
    tauri::async_runtime::spawn_blocking(move || convoy_core::chat::history::read(&source))
        .await
        .map_err(|error| error.to_string())
}

/// Sends a user turn, starting the agent first when it is not running.
#[tauri::command(async)]
pub fn chat_send(
    app: AppHandle,
    id: String,
    text: String,
    images: Option<Vec<Image>>,
    now: Option<bool>,
    workspace: State<'_, Workspace>,
    terminals: State<'_, Arc<Terminals>>,
    chats: State<'_, Arc<Chats>>,
) -> Result<(), String> {
    let images = images.unwrap_or_default();
    if text.trim().is_empty() && images.is_empty() {
        return Err("Type a message first.".into());
    }
    if convoy_core::json::utf16_len(&text) > 100_000 {
        return Err("The message is too long.".into());
    }
    start_chat(&app, &id, &workspace, &terminals, &chats)?;
    // The folder as it was before this message, recorded before the agent
    // can touch it.
    // It is waited for briefly: a very large folder finishes in the
    // background rather than holding the message up.
    if let Ok(folder) = crate::commands::turns::folder_of(&workspace, &id) {
        let label = format!("Before: {}", text.trim());
        let session = id.clone();
        let (done, waited) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = convoy_core::Git::default().record_turn(&folder, &session, &label);
            let _ = done.send(());
        });
        let _ = waited.recv_timeout(std::time::Duration::from_millis(1500));
    }
    chats.deliver(&id, &text, &images, now == Some(true))
}

#[tauri::command]
pub fn chat_answer(
    id: String,
    request: String,
    decision: String,
    chats: State<'_, Arc<Chats>>,
) -> Result<(), String> {
    let decision = Decision::parse(&decision).ok_or("Unknown decision.")?;
    chats.answer(&id, &request, decision)
}

/// Every approval a running chat waits on, across sessions, so a reloaded
/// window — or one that never opened the session — still knows them.
#[tauri::command]
pub fn chat_approvals(chats: State<'_, Arc<Chats>>) -> Vec<WaitingApproval> {
    chats.approvals()
}

#[tauri::command]
pub fn chat_interrupt(id: String, chats: State<'_, Arc<Chats>>) -> Result<(), String> {
    chats.interrupt(&id)
}

/// The models the session's agent last listed, with the session's own
/// choice; none before its chat has run in this window's lifetime.
#[tauri::command]
pub fn chat_models(
    id: String,
    workspace: State<'_, Workspace>,
    chats: State<'_, Arc<Chats>>,
) -> Result<Option<ChatEvent>, String> {
    let Some(ChatEvent::Models { models, .. }) = chats.models(&id) else {
        return Ok(None);
    };
    let (model, effort) = workspace.with(|core| {
        core.session(&id)
            .map(|session| (session.model.clone(), session.effort.clone()))
            .map_err(|error| error.to_string())
    })?;
    Ok(Some(ChatEvent::Models {
        models,
        model: model.filter(|model| !model.is_empty()),
        effort,
    }))
}

/// Chooses the session's model: kept for every later launch, and switched at
/// once in a running chat. None is the agent's default.
#[tauri::command]
pub fn chat_set_model(
    app: AppHandle,
    id: String,
    model: Option<String>,
    workspace: State<'_, Workspace>,
    chats: State<'_, Arc<Chats>>,
) -> Result<(), String> {
    let model = model.filter(|model| !model.is_empty());
    workspace.act(|core| core.set_session_model(&id, model.as_deref()).map(|_| ()))?;
    chats.set_model(&id, model.as_deref())?;
    let _ = app.emit("session:changed", id);
    Ok(())
}

/// Chooses how hard the session's agent thinks, as [`chat_set_model`].
#[tauri::command]
pub fn chat_set_effort(
    app: AppHandle,
    id: String,
    effort: Option<String>,
    workspace: State<'_, Workspace>,
    chats: State<'_, Arc<Chats>>,
) -> Result<(), String> {
    let effort = effort.filter(|effort| !effort.is_empty());
    workspace.act(|core| core.set_session_effort(&id, effort.as_deref()).map(|_| ()))?;
    chats.set_effort(&id, effort.as_deref())?;
    let _ = app.emit("session:changed", id);
    Ok(())
}

/// What a session may do without asking: an open Claude chat follows at once,
/// anything else when it next starts.
#[tauri::command]
pub fn session_set_permission_mode(
    app: AppHandle,
    id: String,
    mode: Option<String>,
    workspace: State<'_, Workspace>,
    chats: State<'_, Arc<Chats>>,
) -> Result<(), String> {
    workspace.act(|core| {
        core.set_session_permission_mode(&id, mode.as_deref())
            .map(|_| ())
    })?;
    // Skipping every question takes a flag Claude only reads at its start.
    match mode.as_deref() {
        Some("bypassPermissions") => {}
        mode => chats.set_permission_mode(
            &id,
            mode.filter(|mode| !mode.is_empty()).unwrap_or("default"),
        )?,
    }
    let _ = app.emit("session:changed", id);
    Ok(())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use convoy_core::model::{Agent, PublishMode, TaskStatus};
    use convoy_core::planning::TaskInput;
    use convoy_core::{Storage, Workspace as CoreWorkspace};
    use tauri::Listener;

    /// A script that prints a recording's agent side, as the agent would.
    fn agent_script(dir: &std::path::Path, agent: &str, name: &str, exit: i32) -> String {
        let fixture = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../linux/crates/convoy-core/tests/fixtures/chat")
            .join(agent)
            .join(format!("{name}.ndjson"));
        let lines: Vec<String> = std::fs::read_to_string(fixture)
            .unwrap()
            .lines()
            .filter_map(|line| {
                let record: serde_json::Value = serde_json::from_str(line).ok()?;
                (record["dir"] == "in").then(|| record["msg"].to_string())
            })
            .collect();
        let file = dir.join(format!("{agent}-{name}.ndjson"));
        std::fs::write(&file, lines.join("\n") + "\n").unwrap();
        // Read the first line we send, then answer with the recording.
        format!(
            "read -r first; printf 'not json from a login shell\\n'; cat '{}'; exit {exit}",
            file.display()
        )
    }

    fn task_session(storage: &Storage, project: &std::path::Path) -> String {
        let mut core = CoreWorkspace::load(storage.workspace_file()).unwrap();
        core.add_project(project).unwrap();
        let project_id = core.state().projects[0].id.clone();
        core.save_task(TaskInput {
            skills: None,
            id: None,
            project_id,
            spec_id: None,
            title: "Chat task".into(),
            details: String::new(),
            findings: String::new(),
            agent: Agent::Claude,
            acp_agent: None,
            mode: PublishMode::None,
            auto_review: false,
        })
        .unwrap();
        let task_id = core.state().tasks[0].id.clone();
        core.prepare_task(&task_id, None).unwrap();
        core.state().tasks[0].session_id.clone().unwrap()
    }

    /// The manager against a fake agent: the recording's events reach the
    /// window in order, and the exit goes through
    /// the same path a terminal's does — a clean one sends the task to review.
    #[test]
    fn a_chat_streams_events_and_its_exit_finishes_the_session() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("project");
        std::fs::create_dir_all(&project).unwrap();
        let storage = Storage::new(root.path().join("state"));
        let session_id = task_session(&storage, &project);

        let app = tauri::test::mock_app();
        app.manage(Workspace::at(storage.clone()));
        let (events_in, events) = mpsc::channel::<serde_json::Value>();
        app.handle().listen("chat:event", move |event| {
            let _ = events_in.send(serde_json::from_str(event.payload()).unwrap());
        });
        let (exits_in, exits) = mpsc::channel::<serde_json::Value>();
        app.handle().listen("terminal:exit", move |event| {
            let _ = exits_in.send(serde_json::from_str(event.payload()).unwrap());
        });

        let chats = Arc::new(Chats::new());
        let script = agent_script(root.path(), "claude", "approval-allow", 0);
        let env = vec![("PATH".to_string(), "/usr/bin:/bin".to_string())];
        chats
            .start(
                Arc::new(Window::new(app.handle())),
                ChatLaunch {
                    id: &session_id,
                    program: "/bin/sh",
                    args: &["-c".to_string(), script],
                    cwd: &project,
                    env: &env,
                    driver: Driver::Claude(convoy_core::chat::claude::ClaudeStream::new("s")),
                },
            )
            .unwrap();
        assert!(chats.running(&session_id));

        let exit = exits
            .recv_timeout(Duration::from_secs(10))
            .expect("no exit event");
        assert_eq!(exit["id"], session_id.as_str());
        assert_eq!(exit["cause"], "exited");
        assert_eq!(exit["clean"], true);
        assert!(!chats.running(&session_id));

        let kinds: Vec<String> = events
            .try_iter()
            .map(|payload| {
                assert_eq!(payload["id"], session_id.as_str());
                payload["event"]["type"].as_str().unwrap().to_string()
            })
            .collect();
        for wanted in [
            "session",
            "turn_started",
            "tool",
            "approval",
            "text_done",
            "turn_ended",
        ] {
            assert!(
                kinds.iter().any(|kind| kind == wanted),
                "{wanted} missing: {kinds:?}"
            );
        }
        assert!(
            kinds.iter().position(|k| k == "approval")
                < kinds.iter().position(|k| k == "turn_ended")
        );
        assert!(!kinds.iter().any(|kind| kind == "error"), "{kinds:?}");

        let core = CoreWorkspace::load(storage.workspace_file()).unwrap();
        assert_eq!(core.state().tasks[0].status, TaskStatus::Review);
    }

    /// An ACP agent end to end: handshake, a queued first turn, streamed
    /// text joined into one message in Convoy's own record of the chat, and
    /// the session id the agent chose kept on the session.
    #[test]
    fn an_acp_chat_runs_and_is_recorded() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("project");
        std::fs::create_dir_all(&project).unwrap();
        let storage = Storage::new(root.path().join("state"));
        let session_id = {
            let mut core = CoreWorkspace::load(storage.workspace_file()).unwrap();
            core.add_project(&project).unwrap();
            let project_id = core.state().projects[0].id.clone();
            let mut input = convoy_core::workspace::NewSession::new(project_id, Agent::Acp, "ACP");
            input.acp_agent = Some("opencode".into());
            core.add_session(input).unwrap();
            core.state().sessions[0].id.clone()
        };

        let app = tauri::test::mock_app();
        app.manage(Workspace::at(storage.clone()));
        let (exits_in, exits) = mpsc::channel::<serde_json::Value>();
        app.handle().listen("terminal:exit", move |event| {
            let _ = exits_in.send(serde_json::from_str(event.payload()).unwrap());
        });

        let update = |text: &str| {
            format!(
                r#"{{"jsonrpc":"2.0","method":"session/update","params":{{"sessionId":"acp-1","update":{{"sessionUpdate":"agent_message_chunk","content":{{"type":"text","text":"{text}"}}}}}}}}"#
            )
        };
        let script = format!(
            // The greeting has no newline, as iTerm2's shell integration.
            "printf '\\033]1337;ShellIntegrationVersion=14;shell=zsh\\007'; read -r l; echo '{}'; read -r l; echo '{}'; read -r l; echo '{}'; echo '{}'; echo '{}'; exit 0",
            r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{}}}"#,
            r#"{"jsonrpc":"2.0","id":2,"result":{"sessionId":"acp-1"}}"#,
            update("Hel"),
            update("lo"),
            r#"{"jsonrpc":"2.0","id":11,"result":{"stopReason":"end_turn","usage":{"inputTokens":120,"outputTokens":30,"cachedReadTokens":20}}}"#,
        );
        let chats = Arc::new(Chats::new());
        let env = vec![("PATH".to_string(), "/usr/bin:/bin".to_string())];
        chats
            .start(
                Arc::new(Window::new(app.handle()).recording(Some(storage.acp_chats()))),
                ChatLaunch {
                    id: &session_id,
                    program: "/bin/sh",
                    args: &["-c".to_string(), script],
                    cwd: &project,
                    env: &env,
                    driver: Driver::Acp(convoy_core::chat::acp::AcpClient::new(
                        convoy_core::chat::acp::Options {
                            cwd: project.to_string_lossy().into_owned(),
                            ..Default::default()
                        },
                    )),
                },
            )
            .unwrap();
        chats.send(&session_id, "hi", &[]).unwrap();
        let exit = exits
            .recv_timeout(Duration::from_secs(10))
            .expect("no exit event");
        assert_eq!(exit["clean"], true);

        let events = convoy_core::chat::history::recorded(&convoy_core::chat::history::acp_file(
            &storage.acp_chats(),
            &session_id,
        ));
        assert!(
            events
                .iter()
                .any(|event| matches!(event, ChatEvent::User { text, .. } if text == "hi")),
            "{events:?}"
        );
        let texts: Vec<&str> = events
            .iter()
            .filter_map(|event| match event {
                ChatEvent::Text { delta, .. } => Some(delta.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(texts, vec!["Hello"], "{events:?}");
        assert!(events
            .iter()
            .any(|event| matches!(event, ChatEvent::TurnEnded { .. })));

        let core = CoreWorkspace::load(storage.workspace_file()).unwrap();
        let session = core.session(&session_id).unwrap();
        assert_eq!(session.provider_id, "acp-1");

        // The turn's tokens are on the Usage page's ledger, under its agent.
        let ledger = std::fs::read_to_string(storage.acp_usage().join("opencode.jsonl")).unwrap();
        let entry: convoy_core::usage::ledger::Entry = serde_json::from_str(ledger.trim()).unwrap();
        assert_eq!((entry.input, entry.output, entry.cache_read), (100, 30, 20));
        assert_eq!(
            std::fs::canonicalize(&entry.cwd).unwrap(),
            std::fs::canonicalize(&project).unwrap()
        );
    }

    /// An agent that dies before its handshake explains itself through
    /// stderr, and the exit is a failure.
    #[test]
    fn an_early_death_is_reported_with_what_it_said() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("project");
        std::fs::create_dir_all(&project).unwrap();
        let storage = Storage::new(root.path().join("state"));
        let session_id = task_session(&storage, &project);

        let app = tauri::test::mock_app();
        app.manage(Workspace::at(storage.clone()));
        let (events_in, events) = mpsc::channel::<serde_json::Value>();
        app.handle().listen("chat:event", move |event| {
            let _ = events_in.send(serde_json::from_str(event.payload()).unwrap());
        });
        let (exits_in, exits) = mpsc::channel::<serde_json::Value>();
        app.handle().listen("terminal:exit", move |event| {
            let _ = exits_in.send(serde_json::from_str(event.payload()).unwrap());
        });
        let chats = Arc::new(Chats::new());
        chats
            .start(
                Arc::new(Window::new(app.handle())),
                ChatLaunch {
                    id: &session_id,
                    program: "/bin/sh",
                    args: &[
                        "-c".to_string(),
                        "echo 'claude: command not found' >&2; exit 127".to_string(),
                    ],
                    cwd: &project,
                    env: &[],
                    driver: Driver::Claude(convoy_core::chat::claude::ClaudeStream::new("s")),
                },
            )
            .unwrap();
        let exit = exits.recv_timeout(Duration::from_secs(10)).unwrap();
        assert_eq!(exit["code"], 127);
        assert_eq!(exit["clean"], false);
        let error = events
            .try_iter()
            .find(|payload| payload["event"]["type"] == "error")
            .expect("no error event");
        assert!(error["event"]["message"]
            .as_str()
            .unwrap()
            .contains("claude: command not found"));
        let core = CoreWorkspace::load(storage.workspace_file()).unwrap();
        assert_eq!(core.state().tasks[0].status, TaskStatus::Failed);
    }

    /// A session is launched in one mode only. While either mode's launch
    /// holds the session, the other is refused before anything is prepared.
    #[test]
    fn a_chat_and_a_terminal_of_one_session_cannot_both_launch() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("project");
        std::fs::create_dir_all(&project).unwrap();
        let storage = Storage::new(root.path().join("state"));
        let session_id = task_session(&storage, &project);
        let app = tauri::test::mock_app();
        app.manage(Workspace::at(storage));
        app.manage(FakeAgent(Mutex::new((
            "/bin/sh".into(),
            vec!["-c".into(), "sleep 30".into()],
        ))));
        let workspace = app.state::<Workspace>();
        let terminals = Arc::new(Terminals::new());
        let chats = Arc::new(Chats::new());
        let start_terminal = || {
            crate::commands::session::start_terminal(
                app.handle(),
                &session_id,
                80,
                24,
                &workspace,
                &terminals,
                &chats,
                None,
            )
        };

        // Held by a launch in progress: both modes are told so.
        let held = terminals.reserve(&session_id).unwrap();
        let busy = Err("This session is already starting.".to_string());
        assert_eq!(
            start_chat(app.handle(), &session_id, &workspace, &terminals, &chats),
            busy
        );
        assert_eq!(start_terminal(), busy);
        assert!(!chats.running(&session_id) && !terminals.running(&session_id));
        drop(held);

        // Released: the chat goes, and the terminal is then refused for it.
        start_chat(app.handle(), &session_id, &workspace, &terminals, &chats).unwrap();
        assert!(chats.running(&session_id));
        assert_eq!(
            start_terminal(),
            Err("This session is running in the chat. Stop it first.".to_string())
        );
        assert!(!terminals.running(&session_id));
        chats.stop(&session_id);
    }

    /// A chat and a terminal started at the same moment: at most one agent.
    #[test]
    fn a_chat_and_a_terminal_started_together_run_at_most_one_agent() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("project");
        std::fs::create_dir_all(&project).unwrap();
        let storage = Storage::new(root.path().join("state"));
        let session_id = task_session(&storage, &project);
        let app = tauri::test::mock_app();
        app.manage(Workspace::at(storage));
        app.manage(FakeAgent(Mutex::new((
            "/bin/sh".into(),
            vec!["-c".into(), "sleep 30".into()],
        ))));
        let terminals = Arc::new(Terminals::new());
        let chats = Arc::new(Chats::new());
        for _ in 0..10 {
            let go = Arc::new(std::sync::Barrier::new(2));
            let chat = {
                let (handle, id, terminals, chats, go) = (
                    app.handle().clone(),
                    session_id.clone(),
                    Arc::clone(&terminals),
                    Arc::clone(&chats),
                    Arc::clone(&go),
                );
                std::thread::spawn(move || {
                    let workspace = handle.state::<Workspace>();
                    go.wait();
                    start_chat(&handle, &id, &workspace, &terminals, &chats)
                })
            };
            let terminal = {
                let (handle, id, terminals, chats, go) = (
                    app.handle().clone(),
                    session_id.clone(),
                    Arc::clone(&terminals),
                    Arc::clone(&chats),
                    Arc::clone(&go),
                );
                std::thread::spawn(move || {
                    let workspace = handle.state::<Workspace>();
                    go.wait();
                    crate::commands::session::start_terminal(
                        &handle, &id, 80, 24, &workspace, &terminals, &chats, None,
                    )
                })
            };
            let (chat, terminal) = (chat.join().unwrap(), terminal.join().unwrap());
            assert!(
                !(chats.running(&session_id) && terminals.running(&session_id)),
                "two agents for one session: chat {chat:?}, terminal {terminal:?}"
            );
            chats.stop(&session_id);
            terminals.stop(&session_id);
            let deadline = std::time::Instant::now() + Duration::from_secs(10);
            while (chats.running(&session_id) || terminals.running(&session_id))
                && std::time::Instant::now() < deadline
            {
                std::thread::sleep(Duration::from_millis(20));
            }
        }
    }

    /// A stop ends a chat that would otherwise run for ever, and it counts as
    /// a stop, not an exit; a turn sent before then is written to the agent.
    #[test]
    fn a_stop_ends_a_waiting_agent_as_stopped() {
        let root = tempfile::tempdir().unwrap();
        let app = tauri::test::mock_app();
        let (exits_in, exits) = mpsc::channel::<serde_json::Value>();
        app.handle().listen("terminal:exit", move |event| {
            let _ = exits_in.send(serde_json::from_str(event.payload()).unwrap());
        });
        let (events_in, events) = mpsc::channel::<serde_json::Value>();
        app.handle().listen("chat:event", move |event| {
            let _ = events_in.send(serde_json::from_str(event.payload()).unwrap());
        });
        let received = root.path().join("received");
        let chats = Arc::new(Chats::new());
        chats
            .start(
                Arc::new(Window::new(app.handle())),
                ChatLaunch {
                    id: "s1",
                    program: "/bin/sh",
                    args: &[
                        "-c".to_string(),
                        format!("exec cat > '{}'", received.display()),
                    ],
                    cwd: root.path(),
                    env: &[("PATH".to_string(), "/usr/bin:/bin".to_string())],
                    driver: Driver::Claude(convoy_core::chat::claude::ClaudeStream::new("s")),
                },
            )
            .unwrap();
        chats.send("s1", "hello", &[]).unwrap();
        // Stopped only once the turn reached the agent.
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while !std::fs::read_to_string(&received).is_ok_and(|text| text.contains("hello")) {
            assert!(
                std::time::Instant::now() < deadline,
                "the turn never arrived"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
        chats.stop("s1");
        let exit = exits.recv_timeout(Duration::from_secs(10)).unwrap();
        assert_eq!(exit["cause"], "stopped");
        assert_eq!(exit["clean"], false);
        let kinds: Vec<serde_json::Value> = events
            .try_iter()
            .map(|p| p["event"]["type"].clone())
            .collect();
        assert_eq!(kinds, ["user", "turn_started"]);
        let written = std::fs::read_to_string(&received).unwrap();
        let lines: Vec<serde_json::Value> = written
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(lines[0]["request"]["subtype"], "initialize");
        assert_eq!(lines[1]["message"]["content"], "hello");
        assert!(chats.send("s1", "again", &[]).is_err());
    }

    /// The models the agent lists are kept for a window that asks later, and
    /// a switch reaches the running agent as a control request.
    #[test]
    fn the_listed_models_are_kept_and_a_switch_is_written() {
        let root = tempfile::tempdir().unwrap();
        let app = tauri::test::mock_app();
        let received = root.path().join("received");
        let init = serde_json::json!({
            "type": "control_response",
            "response": { "subtype": "success", "request_id": "init", "response": {
                "models": [{ "value": "opus", "displayName": "Opus", "supportsEffort": true, "supportedEffortLevels": ["low", "high"] }]
            } }
        });
        let chats = Arc::new(Chats::new());
        chats
            .start(
                Arc::new(Window::new(app.handle())),
                ChatLaunch {
                    id: "s1",
                    program: "/bin/sh",
                    args: &[
                        "-c".to_string(),
                        format!(
                            "printf '%s\\n' '{init}'; exec cat > '{}'",
                            received.display()
                        ),
                    ],
                    cwd: root.path(),
                    env: &[("PATH".to_string(), "/usr/bin:/bin".to_string())],
                    driver: Driver::Claude(convoy_core::chat::claude::ClaudeStream::new("s")),
                },
            )
            .unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while chats.models("s1").is_none() {
            assert!(std::time::Instant::now() < deadline, "no models");
            std::thread::sleep(Duration::from_millis(20));
        }
        let Some(ChatEvent::Models { models, .. }) = chats.models("s1") else {
            unreachable!()
        };
        assert_eq!(models[0].id, "opus");
        assert_eq!(models[0].efforts, ["low", "high"]);

        chats.set_model("s1", Some("opus")).unwrap();
        chats.set_effort("s1", Some("high")).unwrap();
        while !std::fs::read_to_string(&received).is_ok_and(|text| text.contains("effortLevel")) {
            assert!(
                std::time::Instant::now() < deadline,
                "the switch never arrived"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
        let written = std::fs::read_to_string(&received).unwrap();
        let lines: Vec<serde_json::Value> = written
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(lines[1]["request"]["subtype"], "set_model");
        assert_eq!(lines[1]["request"]["model"], "opus");
        assert_eq!(lines[2]["request"]["settings"]["effortLevel"], "high");
        chats.stop("s1");
        // Kept after the process ends; a session not running has nothing to switch.
        while chats.running("s1") {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(chats.models("s1").is_some());
        assert!(chats.set_model("s1", None).is_ok());
    }

    /// The approvals a chat waits on are kept for a window that was not
    /// listening: listed across sessions, gone once answered, and gone with
    /// the process.
    #[test]
    fn waiting_approvals_are_listed_until_answered_or_the_agent_ends() {
        let root = tempfile::tempdir().unwrap();
        let app = tauri::test::mock_app();
        let ask = |request: &str, command: &str| {
            serde_json::json!({
                "type": "control_request",
                "request_id": request,
                "request": {
                    "subtype": "can_use_tool",
                    "tool_name": "Bash",
                    "input": { "command": command },
                    "permission_suggestions": [{ "type": "addRules", "destination": "session" }]
                }
            })
            .to_string()
        };
        let chats = Arc::new(Chats::new());
        let start = |id: &str, lines: Vec<String>| {
            let printed: String = lines
                .iter()
                .map(|line| format!("printf '%s\\n' '{line}'; "))
                .collect();
            chats
                .start(
                    Arc::new(Window::new(app.handle())),
                    ChatLaunch {
                        id,
                        program: "/bin/sh",
                        args: &[
                            "-c".to_string(),
                            format!("{printed}exec cat > '{}'", root.path().join(id).display()),
                        ],
                        cwd: root.path(),
                        env: &[("PATH".to_string(), "/usr/bin:/bin".to_string())],
                        driver: Driver::Claude(convoy_core::chat::claude::ClaudeStream::new("s")),
                    },
                )
                .unwrap();
        };
        let before = now_ms();
        start("s1", vec![ask("r1", "npm test"), ask("r2", "git push")]);
        start("s2", vec![ask("r3", "rm -rf build")]);
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while chats.approvals().len() < 3 {
            assert!(
                std::time::Instant::now() < deadline,
                "{:?}",
                chats.approvals()
            );
            std::thread::sleep(Duration::from_millis(20));
        }
        let listed = chats.approvals();
        let mut seen: Vec<(String, String)> = listed
            .iter()
            .map(|item| {
                assert!(item.at >= before);
                let ChatEvent::Approval {
                    request, always, ..
                } = &item.event
                else {
                    panic!("not an approval: {:?}", item.event)
                };
                assert!(always);
                (item.id.clone(), request.clone())
            })
            .collect();
        seen.sort();
        assert_eq!(
            seen,
            [
                ("s1".into(), "r1".into()),
                ("s1".into(), "r2".into()),
                ("s2".into(), "r3".into())
            ]
        );
        assert!(listed.windows(2).all(|pair| pair[0].at <= pair[1].at));
        let value = serde_json::to_value(&listed[0]).unwrap();
        assert_eq!(value["event"]["type"], "approval");
        assert!(value["at"].is_u64());

        // Answered: gone from the list, the rest still waiting.
        chats.answer("s1", "r1", Decision::Allow).unwrap();
        let requests = |chats: &Chats| -> Vec<String> {
            chats
                .approvals()
                .into_iter()
                .filter_map(|item| match item.event {
                    ChatEvent::Approval { request, .. } => Some(request),
                    _ => None,
                })
                .collect()
        };
        let mut left = requests(&chats);
        left.sort();
        assert_eq!(left, ["r2", "r3"]);

        // The process ended: nothing it asked can be answered.
        chats.stop("s2");
        while chats.running("s2") {
            assert!(std::time::Instant::now() < deadline, "s2 never stopped");
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(requests(&chats), ["r2"]);
        chats.stop("s1");
        while chats.running("s1") {
            assert!(std::time::Instant::now() < deadline, "s1 never stopped");
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(chats.approvals().is_empty());
    }
}

#[cfg(all(test, unix))]
mod starting_together {
    use super::*;

    struct Quiet;

    impl ChatSink for Quiet {
        fn event(&self, _id: &str, _event: &ChatEvent) {}
        fn ended(&self, _id: &str, _how: Ended) {}
    }

    /// Commands from several devices arrive together. Starting one chat twice
    /// must run one agent, not two.
    #[test]
    fn starting_a_chat_twice_at_once_runs_one_agent() {
        let chats = Arc::new(Chats::new());
        let go = Arc::new(std::sync::Barrier::new(8));
        let cwd = std::env::temp_dir();
        let starts: Vec<_> = (0..8)
            .map(|_| {
                let (chats, go, cwd) = (Arc::clone(&chats), Arc::clone(&go), cwd.clone());
                std::thread::spawn(move || {
                    go.wait();
                    chats.start(
                        Arc::new(Quiet),
                        ChatLaunch {
                            id: "twice",
                            program: "/bin/sh",
                            args: &["-c".to_string(), "sleep 30".to_string()],
                            cwd: &cwd,
                            env: &[("PATH".to_string(), "/usr/bin:/bin".to_string())],
                            driver: Driver::Claude(convoy_core::chat::claude::ClaudeStream::new(
                                "s",
                            )),
                        },
                    )
                })
            })
            .collect();
        let results: Vec<_> = starts
            .into_iter()
            .map(|start| start.join().unwrap())
            .collect();
        let started = results.iter().filter(|result| result.is_ok()).count();
        assert_eq!(started, 1, "{results:?}");
        for refused in results.iter().filter_map(|result| result.as_ref().err()) {
            assert_eq!(refused, "This session is already running.");
        }
        assert_eq!(chats.ids(), vec!["twice".to_string()]);
        chats.stop("twice");
    }

    #[test]
    fn a_start_that_fails_does_not_keep_the_id() {
        let chats = Arc::new(Chats::new());
        let cwd = std::env::temp_dir();
        let launch = |program: &'static str| {
            chats.start(
                Arc::new(Quiet),
                ChatLaunch {
                    id: "broken",
                    program,
                    args: &["-c".to_string(), "sleep 30".to_string()],
                    cwd: &cwd,
                    env: &[],
                    driver: Driver::Claude(convoy_core::chat::claude::ClaudeStream::new("s")),
                },
            )
        };
        assert!(launch("/nonexistent/program").is_err());
        assert!(launch("/bin/sh").is_ok());
        chats.stop("broken");
    }
}
