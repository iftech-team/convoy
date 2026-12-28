//! The terminal, with nothing above it.
//!
//! This crate knows how to run an agent in a pty and how to stop it, and
//! nothing about windows, workspaces or tasks. That is not tidiness for its
//! own sake: a test binary that links a web view cannot even be loaded on
//! Windows, so the one place where Windows behaviour differs most — ConPTY —
//! could not be tested on the platform it exists for.
//!
//! Output is pushed rather than polled. An agent can emit thousands of lines a
//! second, and a poll would either lag behind it or spin.

use portable_pty::{CommandBuilder, MasterPty, NativePtySystem, PtySize, PtySystem};
use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex};

/// Text from a read, with a character the read cut in half kept back for the
/// next one. A read ends wherever the pty's buffer did, often in the middle
/// of a `─` or a Cyrillic letter, and decoding each read on its own drew
/// those as `�`. Bytes that can never be text still are.
pub fn decode(pending: &mut Vec<u8>, chunk: &[u8]) -> String {
    pending.extend_from_slice(chunk);
    let mut text = String::new();
    let mut rest: &[u8] = pending;
    loop {
        match std::str::from_utf8(rest) {
            Ok(valid) => {
                text.push_str(valid);
                rest = &[];
                break;
            }
            Err(error) => {
                let (valid, after) = rest.split_at(error.valid_up_to());
                text.push_str(std::str::from_utf8(valid).unwrap_or_default());
                match error.error_len() {
                    // Cut off at the end: wait for the rest of it.
                    None => {
                        rest = after;
                        break;
                    }
                    Some(bad) => {
                        text.push(char::REPLACEMENT_CHARACTER);
                        rest = &after[bad..];
                    }
                }
            }
        }
    }
    *pending = rest.to_vec();
    text
}

/// How a session ended. The three are not interchangeable: a stop is a
/// failure, hibernation is not, and only an exit carries a code.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ended {
    Exited(i32),
    /// The user pressed Stop.
    Stopped,
    /// Stopped because it had been idle since it reported a finished turn.
    Hibernated,
}

/// Where a session's output and its ending go. Implemented by the app; the
/// tests implement it with a channel.
pub trait Sink: Send + Sync + 'static {
    fn data(&self, id: &str, data: &str);
    fn ended(&self, id: &str, how: Ended);
}

/// Everything needed to start one agent. Grouped rather than passed loose:
/// seven positional arguments of which three are strings invites the kind of
/// mistake a compiler cannot catch.
pub struct Launch<'a> {
    pub id: &'a str,
    pub program: &'a str,
    pub args: &'a [String],
    pub cwd: &'a std::path::Path,
    /// The complete environment. The agent must not inherit this process's own
    /// conversation markers.
    pub env: &'a [(String, String)],
    pub cols: u16,
    pub rows: u16,
}

/// One running agent: the pty it owns, the handle to write into it, and the
/// process-group leader used to stop the whole tree.
struct Session {
    master: Box<dyn MasterPty + Send>,
    /// What is typed, in order, to the thread that writes it: a program that
    /// does not read its input blocks the write, and the lock over every
    /// session must not wait for it.
    input: Sender<String>,
    pid: Option<u32>,
    stopping: bool,
    hibernating: bool,
    /// What it printed since [`Terminals::submit`] began to watch, while one
    /// does.
    echo: Arc<Mutex<Option<String>>>,
    /// The person typed something and has not sent it.
    draft: bool,
}

/// How [`Terminals::submit`] went.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Submitted {
    Sent,
    /// The person has a line half typed: nothing was written.
    Draft,
    /// The agent did not show the text, as when it asks a question instead
    /// of taking input: Enter was not pressed.
    NotTaken,
}

/// Printed text down to what it says: no escape sequences, no spaces, since
/// a terminal draws a line in pieces and moves over the gaps.
fn squeezed(text: &str) -> String {
    let mut out = String::new();
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            match chars.next() {
                Some('[') => while chars.next().is_some_and(|c| !('@'..='~').contains(&c)) {},
                Some(']') => {
                    while let Some(c) = chars.next() {
                        if c == '\x07' {
                            break;
                        }
                        if c == '\x1b' {
                            chars.next();
                            break;
                        }
                    }
                }
                _ => {}
            }
        } else if !c.is_whitespace() && !c.is_control() {
            out.push(c);
        }
    }
    out
}

/// Whether what the person typed leaves a line unsent. `None` when it says
/// nothing of it, such as an arrow key or the terminal's own replies.
fn leaves_draft(data: &str) -> Option<bool> {
    if let Some(pasted) = data.strip_prefix("\x1b[200~") {
        return Some(!pasted.ends_with('\r'));
    }
    if data.starts_with('\x1b') {
        return None;
    }
    // Enter sends the line; Ctrl-C and Ctrl-U clear it.
    match data.rfind(['\r', '\x03', '\x15']) {
        Some(at) => Some(data[at + 1..].chars().any(|c| !c.is_control())),
        None => data.chars().any(|c| !c.is_control()).then_some(true),
    }
}

/// The shell the system has for the user: the one in their account on macOS
/// and Linux, `%ComSpec%` on Windows. `$SHELL` is left out, since it keeps the
/// old one until the next login.
pub fn system_shell() -> String {
    let mut command = CommandBuilder::new_default_prog();
    command.env_remove("SHELL");
    command.get_shell()
}

#[derive(Default)]
pub struct Terminals {
    sessions: Mutex<HashMap<String, Session>>,
    /// Ids being started: claimed before the process exists and released once
    /// the session is registered (or the start failed). Two starts of the same
    /// id at once, which commands from several devices can be, must not both
    /// get as far as running an agent.
    starting: Mutex<HashSet<String>>,
    /// Sessions being launched in either mode, a terminal or a chat: held
    /// from before the launch is prepared until the process is running.
    launching: Mutex<HashSet<String>>,
}

/// A session reserved for launching, in a terminal or a chat. Dropping it
/// lets the session be launched again.
pub struct Reservation<'a> {
    terminals: &'a Terminals,
    id: String,
}

impl Drop for Reservation<'_> {
    fn drop(&mut self) {
        if let Ok(mut launching) = self.terminals.launching.lock() {
            launching.remove(&self.id);
        }
    }
}

/// An id claimed for a start. Dropping it lets the id be started again.
struct Starting<'a> {
    terminals: &'a Terminals,
    id: String,
}

impl Drop for Starting<'_> {
    fn drop(&mut self) {
        if let Ok(mut starting) = self.terminals.starting.lock() {
            starting.remove(&self.id);
        }
    }
}

impl Terminals {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn running(&self, id: &str) -> bool {
        self.sessions
            .lock()
            .is_ok_and(|sessions| sessions.contains_key(id))
    }

    /// Reserves the session for a launch in either mode, before anything is
    /// prepared for it: a terminal and a chat of one session started at once
    /// would otherwise both get as far as running an agent, and a second start
    /// of a running manager would replace its secret.
    pub fn reserve(&self, id: &str) -> Result<Reservation<'_>, String> {
        let mut launching = self
            .launching
            .lock()
            .map_err(|_| "Terminals unavailable.")?;
        if !launching.insert(id.to_string()) {
            return Err("This session is already starting.".into());
        }
        Ok(Reservation {
            terminals: self,
            id: id.to_string(),
        })
    }

    /// Claims `id` for a start, failing if it runs or is being started. Checked
    /// and claimed under one lock, so only one of two racing starts gets it.
    fn claim(&self, id: &str) -> Result<Starting<'_>, String> {
        let sessions = self.sessions.lock().map_err(|_| "Terminals unavailable.")?;
        let mut starting = self.starting.lock().map_err(|_| "Terminals unavailable.")?;
        if sessions.contains_key(id) || !starting.insert(id.to_string()) {
            return Err("This session is already running.".into());
        }
        Ok(Starting {
            terminals: self,
            id: id.to_string(),
        })
    }

    pub fn ids(&self) -> Vec<String> {
        self.sessions
            .lock()
            .map(|sessions| sessions.keys().cloned().collect())
            .unwrap_or_default()
    }

    /// Starts a command in a new pty and streams its output to `sink`.
    /// Returns the child's process id.
    pub fn start(self: &Arc<Self>, sink: Arc<dyn Sink>, launch: Launch<'_>) -> Result<u32, String> {
        let Launch {
            id,
            program,
            args,
            cwd,
            env,
            cols,
            rows,
        } = launch;
        let _claimed = self.claim(id)?;

        let pty = NativePtySystem::default();
        let pair = pty
            .openpty(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|error| error.to_string())?;
        let master = pair.master;
        let slave = pair.slave;

        let mut command = CommandBuilder::new(program);
        command.args(args);
        command.cwd(cwd);
        // The environment is replaced rather than extended: the agent must not
        // inherit this process's own conversation markers.
        command.env_clear();
        for (key, value) in env {
            command.env(key, value);
        }

        let mut child = slave
            .spawn_command(command)
            .map_err(|error| error.to_string())?;
        let pid = child.process_id();

        // The slave has to go now that the child owns its own copy. Holding it
        // keeps the pty open forever: the master never reaches EOF, the reader
        // never returns, and the child is never reaped — so the exit code that
        // decides a task's fate never arrives.
        drop(slave);

        let mut writer = master.take_writer().map_err(|error| error.to_string())?;
        let mut reader = master
            .try_clone_reader()
            .map_err(|error| error.to_string())?;

        // Writing can block too. The thread ends with the session.
        let (input, typed) = channel::<String>();
        std::thread::spawn(move || {
            for data in typed {
                if writer
                    .write_all(data.as_bytes())
                    .and_then(|()| writer.flush())
                    .is_err()
                {
                    break;
                }
            }
        });

        // Reading blocks, so it gets a thread of its own.
        let session_id = id.to_string();
        let reading = Arc::clone(&sink);
        let reading_id = session_id.clone();
        let echo: Arc<Mutex<Option<String>>> = Arc::default();
        let watched = Arc::clone(&echo);
        std::thread::spawn(move || {
            let mut buffer = [0u8; 16 * 1024];
            let mut pending = Vec::new();
            loop {
                match reader.read(&mut buffer) {
                    Ok(0) | Err(_) => break,
                    Ok(read) => {
                        let text = decode(&mut pending, &buffer[..read]);
                        if !text.is_empty() {
                            if let Ok(mut watched) = watched.lock() {
                                if let Some(seen) = watched.as_mut() {
                                    seen.push_str(&text);
                                }
                            }
                            reading.data(&reading_id, &text);
                        }
                    }
                }
            }
            if !pending.is_empty() {
                reading.data(&reading_id, &String::from_utf8_lossy(&pending));
            }
        });

        // Reaping gets another. Waiting for the reader to see EOF first would
        // be simpler, and on Unix it works: the pty closes when the child
        // goes. ConPTY does not, so a killed agent would never be reported and
        // its task would sit in `building` for ever. The exit code comes from
        // `wait`, and dropping the session afterwards closes the pty, which is
        // what finally releases the reader.
        let terminals = Arc::clone(self);
        std::thread::spawn(move || {
            let code = child
                .wait()
                .map(|status| status.exit_code() as i32)
                .unwrap_or(1);
            // A moment for the reader to drain what the child wrote last.
            std::thread::sleep(std::time::Duration::from_millis(150));
            sink.ended(&session_id, terminals.take(&session_id, code));
        });

        if let Ok(mut sessions) = self.sessions.lock() {
            sessions.insert(
                id.to_string(),
                Session {
                    master,
                    input,
                    pid,
                    stopping: false,
                    hibernating: false,
                    echo,
                    draft: false,
                },
            );
        }
        Ok(pid.unwrap_or(0))
    }

    /// Removes the session and says how it ended, which is what decides the
    /// fate of the task behind it.
    fn take(&self, id: &str, code: i32) -> Ended {
        let session = self
            .sessions
            .lock()
            .ok()
            .and_then(|mut sessions| sessions.remove(id));
        match session {
            Some(session) if session.hibernating => Ended::Hibernated,
            Some(session) if session.stopping => Ended::Stopped,
            _ => Ended::Exited(code),
        }
    }

    pub fn write(&self, id: &str, data: &str) -> Result<(), String> {
        let sessions = self.sessions.lock().map_err(|_| "Terminal unavailable.")?;
        let Some(session) = sessions.get(id) else {
            return Err("Start or resume the target session first.".into());
        };
        session
            .input
            .send(data.to_string())
            .map_err(|_| "Terminal unavailable.".into())
    }

    /// What the person types, which is remembered as a draft until sent.
    pub fn type_in(&self, id: &str, data: &str) -> Result<(), String> {
        if let Some(draft) = leaves_draft(data) {
            if let Ok(mut sessions) = self.sessions.lock() {
                if let Some(session) = sessions.get_mut(id) {
                    session.draft = draft;
                }
            }
        }
        self.write(id, data)
    }

    /// Pastes `text` and sends it, for a message no person is there to
    /// watch. Enter is pressed only once the agent has shown the text, by
    /// the `mark` it starts with or as a collapsed paste: an agent that is
    /// asking for an approval ignores a paste, and Enter there would answer
    /// its question. Never over a line the person has half typed. Blocks for
    /// up to `patience`.
    pub fn submit(
        &self,
        id: &str,
        text: &str,
        mark: &str,
        patience: std::time::Duration,
    ) -> Result<Submitted, String> {
        let echo = {
            let sessions = self.sessions.lock().map_err(|_| "Terminal unavailable.")?;
            let session = sessions
                .get(id)
                .ok_or("Start or resume the target session first.")?;
            if session.draft {
                return Ok(Submitted::Draft);
            }
            Arc::clone(&session.echo)
        };
        let watch = |on: bool| {
            if let Ok(mut seen) = echo.lock() {
                *seen = on.then(String::new);
            }
        };
        let mark = squeezed(mark);
        watch(true);
        let written = self.write(id, &format!("\x1b[200~{text}\x1b[201~"));
        if let Err(error) = written {
            watch(false);
            return Err(error);
        }
        let deadline = std::time::Instant::now() + patience;
        let taken = loop {
            std::thread::sleep(std::time::Duration::from_millis(50));
            let shown = echo
                .lock()
                .ok()
                .and_then(|seen| seen.as_deref().map(squeezed))
                .unwrap_or_default();
            if [mark.as_str(), "[Pastedtext", "[PastedContent"]
                .iter()
                .any(|sign| shown.contains(sign))
            {
                break true;
            }
            if std::time::Instant::now() >= deadline {
                break false;
            }
        };
        watch(false);
        if !taken {
            return Ok(Submitted::NotTaken);
        }
        // A moment for the agent to settle the paste before Enter.
        std::thread::sleep(std::time::Duration::from_millis(100));
        self.write(id, "\r")?;
        Ok(Submitted::Sent)
    }

    pub fn resize(&self, id: &str, cols: u16, rows: u16) -> Result<(), String> {
        let sessions = self.sessions.lock().map_err(|_| "Terminal unavailable.")?;
        let Some(session) = sessions.get(id) else {
            return Ok(());
        };
        session
            .master
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|error| error.to_string())
    }

    /// Stopping because the agent has been idle since it reported a finished
    /// turn. The process ends the same way; the bookkeeping does not.
    pub fn hibernate(self: &Arc<Self>, id: &str) {
        if let Ok(mut sessions) = self.sessions.lock() {
            if let Some(session) = sessions.get_mut(id) {
                session.hibernating = true;
            }
        }
        self.stop(id);
    }

    /// Stops the process group, so the agent's own children go with it, then
    /// insists after a grace period. Takes `Arc<Self>` because the follow-up
    /// runs on its own thread and has to keep the registry alive.
    pub fn stop(self: &Arc<Self>, id: &str) {
        let pid = {
            let Ok(mut sessions) = self.sessions.lock() else {
                return;
            };
            let Some(session) = sessions.get_mut(id) else {
                return;
            };
            if session.stopping {
                return;
            }
            session.stopping = true;
            session.pid
        };
        let Some(pid) = pid else { return };
        self.ask_to_stop(id, pid);

        let terminals = Arc::clone(self);
        let id = id.to_string();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(1500));
            if terminals.running(&id) {
                insist(pid);
            }
        });
    }
}

impl Terminals {
    /// The first, polite half of a stop. On Unix the process group is hung up.
    /// Windows has no process groups and `taskkill` without `/F` does nothing
    /// to a console program, so the agent is sent the interrupt a person would
    /// have typed — which is exactly what it is written to handle.
    fn ask_to_stop(&self, id: &str, pid: u32) {
        #[cfg(unix)]
        {
            let _ = id;
            // Negative pid is the process group: the agent spawns its own
            // children, and signalling only the leader would leave them.
            unsafe {
                libc::killpg(pid as i32, libc::SIGHUP);
            }
        }
        #[cfg(windows)]
        {
            let _ = pid;
            let _ = self.write(id, "\u{3}");
        }
    }
}

/// The second half, a second and a half later, for a child that ignored the
/// first.
#[cfg(unix)]
fn insist(pid: u32) {
    unsafe {
        libc::killpg(pid as i32, libc::SIGKILL);
    }
}

#[cfg(windows)]
fn insist(pid: u32) {
    use std::os::windows::process::CommandExt;
    use std::process::Stdio;

    // ConPTY has no process groups, so the tree is walked by `taskkill /T`.
    // Convoy is a windowed program with no console of its own, so without
    // CREATE_NO_WINDOW this flashes one up and takes the focus with it.
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let _ = std::process::Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .status();
}

#[cfg(test)]
mod decoding {
    use super::decode;

    #[test]
    fn a_character_split_across_reads_comes_out_whole() {
        let line = "──── Привет 🙂".as_bytes();
        for cut in 0..=line.len() {
            let mut pending = Vec::new();
            let mut text = decode(&mut pending, &line[..cut]);
            text += &decode(&mut pending, &line[cut..]);
            assert_eq!(text, "──── Привет 🙂", "cut at {cut}");
            assert!(pending.is_empty());
        }
    }

    #[test]
    fn bytes_that_are_never_text_are_replaced_and_reading_goes_on() {
        let mut pending = Vec::new();
        assert_eq!(decode(&mut pending, b"a\xffb"), "a\u{FFFD}b");
        assert_eq!(decode(&mut pending, b"\xe2\x94"), "");
        assert_eq!(decode(&mut pending, b"\x80!"), "─!");
    }
}
