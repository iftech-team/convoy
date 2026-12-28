//! Manager sessions' helpers, as the running app serves them.
//!
//! The rules are `convoy_core::helpers`; this runs them. A thread picks up
//! the request files a manager's `convoy --session …` writes, every half
//! second whether or not the window is open, and answers each with a result
//! file. Helpers start as chats, so their events — and their approvals —
//! reach the window like any other chat's. One asked for in a terminal is
//! followed by what its agent's hooks report instead.
//!
//! Any other session asks the same way for its place in Convoy and its
//! project's other sessions (`convoy_core::peers`), and what it writes to one
//! is carried from here.

use convoy_core::helpers::{
    self, authorize, children, create_helper, finish_task, overview, own_helpers, plan_spawn,
    supervising, target, Command, Exit, HelperView, ManagerLaunch, Request, Response, Settled,
    Tokens, Tracker,
};
use convoy_core::model::{ActivityKind, PublishMode, Session};
use convoy_core::monitor::{read_status, AgentState};
use convoy_core::peers::{self, Live, Mail, Mailbox};
use convoy_core::planning::TaskInput;
use serde_json::json;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, Runtime};

use crate::chat::{is_running, Chats};
use crate::commands::{Repositories, Workspace};
use crate::pty::{Ended, Submitted, Terminals};

/// How often requests are looked for.
const POLL: Duration = Duration::from_millis(500);
/// How long a terminal may take to show a message typed into it.
const ECHO: Duration = Duration::from_secs(3);
/// When a message that could not be handed over is tried again.
const RETRY_MS: u64 = 20_000;
/// The size of a terminal started with no window showing it.
const COLUMNS: u16 = 160;
const ROWS: u16 = 48;

/// The secrets of running managers and what is known of their helpers.
pub struct Helpers {
    tokens: Mutex<Tokens>,
    tracker: Mutex<Tracker>,
    mailbox: Mutex<Mailbox>,
    /// Helpers started in a terminal, with the time of the last hook report
    /// read of each, in milliseconds.
    terminal: Mutex<HashMap<String, f64>>,
    /// The binary a manager runs: this one, re-entered in `--session` mode.
    bin: PathBuf,
}

impl Default for Helpers {
    fn default() -> Self {
        Helpers::with_bin(std::env::current_exe().unwrap_or_default())
    }
}

impl Helpers {
    pub fn with_bin(bin: PathBuf) -> Self {
        Helpers {
            tokens: Mutex::new(Tokens::default()),
            tracker: Mutex::new(Tracker::default()),
            mailbox: Mutex::new(Mailbox::default()),
            terminal: Mutex::default(),
            bin,
        }
    }

    /// A fresh secret and what goes with it, for a session that is connected
    /// to the others or is a manager; nothing for any other.
    pub fn launch_for(&self, workspace: &Workspace, id: &str) -> Option<ManagerLaunch> {
        let allowed = workspace
            .with(|core| {
                Ok(core.session(id).is_ok_and(|session| {
                    peers::connected(core, session)
                        || (session.is_manager() && session.parent_id.is_none())
                }))
            })
            .unwrap_or(false);
        if !allowed {
            return None;
        }
        let token = self.tokens.lock().ok()?.issue(id);
        Some(ManagerLaunch {
            token,
            bin: self.bin.clone(),
            requests: helpers::requests_dir(&workspace.storage),
        })
    }

    /// The manager stopped: its secret goes with it.
    pub fn revoke(&self, id: &str) {
        if let Ok(mut tokens) = self.tokens.lock() {
            tokens.revoke(id);
        }
    }

    fn status(&self, id: &str, running: bool) -> helpers::HelperStatus {
        self.tracker
            .lock()
            .map(|tracker| tracker.status(id, running))
            .unwrap_or(helpers::HelperStatus::Running)
    }

    /// A message is on its way to a terminal helper that had finished: it is
    /// in a turn from now, so that waiting for it does not find the last one.
    fn written_to(&self, id: &str) {
        let terminal = self.terminal.lock().is_ok_and(|all| all.contains_key(id));
        if let Ok(mut tracker) = self.tracker.lock() {
            if terminal && !tracker.status(id, true).busy() {
                tracker.reported(id, AgentState::Working);
            }
        }
    }

    fn last_text(&self, id: &str) -> Option<String> {
        self.tracker
            .lock()
            .ok()?
            .get(id)
            .and_then(|tracked| tracked.last_text.clone())
    }
}

/// Every chat event passes here; a helper's finished turn is recorded on its
/// manager.
pub fn chat_event<R: Runtime>(app: &AppHandle<R>, id: &str, event: &convoy_core::chat::ChatEvent) {
    let Some(helpers) = app.try_state::<Helpers>() else {
        return;
    };
    let settled = helpers
        .tracker
        .lock()
        .ok()
        .and_then(|mut tracker| tracker.observe(id, event));
    if let Some(settled) = settled {
        record_settled(app, &settled);
    }
}

/// Every agent process ending passes here, terminal or chat.
pub fn process_ended<R: Runtime>(app: &AppHandle<R>, id: &str, how: Ended) {
    let Some(helpers) = app.try_state::<Helpers>() else {
        return;
    };
    helpers.revoke(id);
    let exit = match how {
        Ended::Exited(code) => Exit::Code(code),
        Ended::Stopped | Ended::Hibernated => Exit::Stopped,
    };
    let settled = helpers
        .tracker
        .lock()
        .ok()
        .and_then(|mut tracker| tracker.ended(id, exit));
    if let Some(settled) = settled {
        record_settled(app, &settled);
    }
}

fn record_settled<R: Runtime>(app: &AppHandle<R>, settled: &Settled) {
    let Some(workspace) = app.try_state::<Workspace>() else {
        return;
    };
    let (kind, word) = match settled.status {
        helpers::HelperStatus::Done => (ActivityKind::Done, "Helper finished"),
        helpers::HelperStatus::Stopped => (ActivityKind::Exited, "Helper stopped"),
        _ => (ActivityKind::Exited, "Helper failed"),
    };
    let _ = workspace.act(|core| {
        let title = core.session(&settled.child)?.title.clone();
        core.record(kind, &settled.parent, &format!("{word}: {title}"))
            .map(|_| ())
    });
    let _ = app.emit("session:changed", settled.parent.clone());
}

/// Starts the thread that answers requests. It runs until the app exits.
pub fn start_poller<R: Runtime>(app: AppHandle<R>) {
    std::thread::Builder::new()
        .name("convoy-helpers".into())
        .spawn(move || {
            let mut turns: u64 = 0;
            loop {
                poll_once(&app, turns % 120 == 0);
                turns = turns.wrapping_add(1);
                std::thread::sleep(POLL);
            }
        })
        .ok();
}

/// One pass: say the app is here, tidy now and then, answer what waits.
pub fn poll_once<R: Runtime>(app: &AppHandle<R>, tidy: bool) {
    let Some(workspace) = app.try_state::<Workspace>() else {
        return;
    };
    let dir = helpers::requests_dir(&workspace.storage);
    let _ = helpers::heartbeat(&dir);
    if tidy {
        helpers::cleanup(&dir, std::time::SystemTime::now());
    }
    poll_terminals(app, &workspace.storage.telemetry());
    for path in helpers::pending(&dir) {
        answer_file(app, &dir, &path);
    }
}

/// A terminal helper sends no chat events: its agent's hooks say when it
/// works, asks something or has finished.
fn poll_terminals<R: Runtime>(app: &AppHandle<R>, root: &Path) {
    let (Some(helpers), Some(terminals)) = (
        app.try_state::<Helpers>(),
        app.try_state::<Arc<Terminals>>(),
    ) else {
        return;
    };
    let followed: Vec<(String, f64)> = helpers
        .terminal
        .lock()
        .map(|all| all.iter().map(|(id, at)| (id.clone(), *at)).collect())
        .unwrap_or_default();
    for (id, since) in followed {
        // Shown as a chat since, its events say all this.
        if !terminals.running(&id) {
            continue;
        }
        let Some(status) = read_status(root, &id, since, helpers::now_ms() as f64) else {
            continue;
        };
        if let Ok(mut all) = helpers.terminal.lock() {
            all.insert(id.clone(), status.at);
        }
        let settled = helpers
            .tracker
            .lock()
            .ok()
            .and_then(|mut tracker| tracker.reported(&id, status.state));
        if let Some(settled) = settled {
            record_settled(app, &settled);
        }
    }
}

fn answer_file<R: Runtime>(app: &AppHandle<R>, dir: &Path, path: &Path) {
    let stem = path
        .file_name()
        .and_then(|name| name.to_str())
        .and_then(|name| name.strip_suffix(".json"))
        .unwrap_or_default()
        .to_string();
    let response = match helpers::read_request(path) {
        Ok(request) if request.id != stem => Response::error("Invalid request."),
        Ok(request) if helpers::now_ms().saturating_sub(request.at) > helpers::STALE_MS => {
            Response::error("The request expired.")
        }
        Ok(request) => handle(app, &request),
        Err(error) => Response::error(error.to_string()),
    };
    // Removed first, so a slow write can never have it answered twice.
    let _ = std::fs::remove_file(path);
    let _ = helpers::write_result(dir, &stem, &response);
}

/// Answers one request.
pub fn handle<R: Runtime>(app: &AppHandle<R>, request: &Request) -> Response {
    let (Some(workspace), Some(helpers), Some(terminals), Some(chats)) = (
        app.try_state::<Workspace>(),
        app.try_state::<Helpers>(),
        app.try_state::<Arc<Terminals>>(),
        app.try_state::<Arc<Chats>>(),
    ) else {
        return Response::error("Convoy is starting. Try again in a moment.");
    };
    let caller = {
        let Ok(tokens) = helpers.tokens.lock() else {
            return Response::error("Convoy is busy.");
        };
        match workspace.act(|core| authorize(core, &tokens, request).cloned()) {
            Ok(caller) => caller,
            Err(error) => return Response::error(error),
        }
    };
    let running = |id: &str| is_running(&terminals, &chats, id);
    let view = |id: &str| -> Result<HelperView, String> {
        let (title, agent) = workspace.act(|core| {
            let session = core.session(id)?;
            Ok((session.title.clone(), session.agent.as_str().to_string()))
        })?;
        Ok(HelperView {
            id: id.to_string(),
            status: helpers.status(id, running(id)),
            title,
            agent,
        })
    };
    let result: Result<serde_json::Value, String> = match &request.command {
        Command::Spawn(spawn) => spawn_helper(
            app, &workspace, &helpers, &terminals, &chats, &caller, spawn,
        )
        .map(|id| json!({ "id": id })),
        Command::Status { ids } => workspace
            .act(|core| own_helpers(core, &caller.id, ids))
            .and_then(|_| ids.iter().map(|id| view(id)).collect::<Result<Vec<_>, _>>())
            .map(|list| json!(list)),
        Command::List => workspace
            .with(|core| {
                Ok(children(core, &caller.id)
                    .iter()
                    .map(|session| session.id.clone())
                    .collect::<Vec<_>>())
            })
            .and_then(|ids| ids.iter().map(|id| view(id)).collect::<Result<Vec<_>, _>>())
            .map(|list| json!(list)),
        // A supervisor reads any session's answer; a connected session those
        // of its project; a manager its helpers'.
        Command::Output { id } => workspace
            .act(|core| {
                if caller.is_supervisor() {
                    target(core, &caller, id).map(|_| ())
                } else if peers::connected(core, &caller) {
                    peers::target(core, &caller, id).map(|_| ())
                } else {
                    own_helpers(core, &caller.id, std::slice::from_ref(id))
                }
            })
            .and_then(|_| output_of(&workspace, &helpers, id))
            .map(|text| json!({ "text": text })),
        Command::Place => {
            let states = states(app);
            connected(&workspace, &caller).and_then(|_| {
                workspace.act(|core| {
                    let live = Live {
                        running: &running,
                        states: &states,
                    };
                    peers::place(core, &caller, &live).map(|place| json!(place))
                })
            })
        }
        Command::Peers => {
            let states = states(app);
            connected(&workspace, &caller).and_then(|_| {
                workspace.act(|core| {
                    let live = Live {
                        running: &running,
                        states: &states,
                    };
                    Ok(json!(peers::peers(core, &caller, &live)))
                })
            })
        }
        Command::Message { id, text, wake } => connected(&workspace, &caller)
            .and_then(|_| {
                message(
                    app, &workspace, &helpers, &terminals, &chats, &caller, id, text, *wake,
                )
            })
            .map(|said| json!(said)),
        Command::Task { title, details } => connected(&workspace, &caller)
            .and_then(|_| add_task(app, &workspace, &caller, title, details))
            .map(|id| json!({ "id": id })),
        Command::Review => connected(&workspace, &caller)
            .and_then(|_| request_review(app, &workspace, &terminals, &chats, &caller))
            .map(|id| json!({ "id": id, "note": "Its findings come to you as a message. Go on, or end your turn." })),
        Command::Overview { project } => {
            let states = states(app);
            workspace
                .act(|core| {
                    supervising(&caller)?;
                    overview(core, &caller, project.as_deref(), &running, &states)
                })
                .map(|overview| json!(overview))
        }
        Command::Resume { id } => {
            resume(app, &workspace, &helpers, &terminals, &chats, &caller, id).map(|_| json!({}))
        }
        Command::Send { id, text } => {
            send(&workspace, &terminals, &chats, &caller, id, text).map(|_| json!({}))
        }
        Command::Queue { project, run } => workspace
            .act(|core| {
                supervising(&caller)?;
                core.project(project).map(|_| ())
            })
            .and_then(|_| {
                app.emit_to(
                    "main",
                    "remote:queue",
                    json!({ "start": run, "projectId": project }),
                )
                .map_err(|error| error.to_string())
            })
            .map(|_| json!({})),
        Command::Done { task } => workspace
            .act(|core| finish_task(core, &caller, task))
            .map(|_| json!({})),
        Command::Handoff {
            id,
            agent,
            model,
            text,
        } => workspace
            .act(|core| {
                supervising(&caller)?;
                let session = target(core, &caller, id)?;
                Ok(agent
                    .clone()
                    .unwrap_or_else(|| session.agent.as_str().to_string()))
            })
            .and_then(|agent| {
                crate::cleanup::restore(app, id)?;
                crate::commands::handoff::hand_over(
                    app,
                    &workspace,
                    &terminals,
                    &chats,
                    id,
                    &agent,
                    model.clone(),
                    text.clone(),
                )
            })
            .map(|created| json!({ "id": created })),
        Command::Notify { text } => supervising(&caller)
            .and_then(|_| helpers::message(text).map(str::to_string))
            .map_err(|error| error.to_string())
            .and_then(|text| {
                let remote = app
                    .try_state::<Arc<crate::remote::Remote>>()
                    .ok_or("Convoy Remote is not set up here.")?;
                remote.notify(&caller, &text)
            })
            .map(|_| json!({})),
    };
    match result {
        Ok(value) => Response::value(value),
        Err(error) => Response::error(error),
    }
}

fn states<R: Runtime>(app: &AppHandle<R>) -> HashMap<String, String> {
    app.try_state::<Arc<crate::remote::Remote>>()
        .map(|remote| remote.states())
        .unwrap_or_default()
}

/// A manager keeps its helpers when sessions are not connected, and gets
/// none of the rest.
fn connected(workspace: &Workspace, caller: &Session) -> Result<(), String> {
    if workspace.with(|core| Ok(peers::connected(core, caller)))? {
        Ok(())
    } else {
        Err("Sessions are not connected in Convoy's settings.".into())
    }
}

/// Sends a message from one session to another, and says what became of it.
#[allow(clippy::too_many_arguments)]
fn message<R: Runtime>(
    app: &AppHandle<R>,
    workspace: &Workspace,
    helpers: &Helpers,
    terminals: &Arc<Terminals>,
    chats: &Arc<Chats>,
    caller: &Session,
    id: &str,
    text: &str,
    wake: bool,
) -> Result<String, String> {
    let mail = workspace.act(|core| peers::compose(core, caller, id, text))?;
    let mut mailbox = helpers
        .mailbox
        .lock()
        .map_err(|_| "Convoy is busy.".to_string())?;
    mailbox
        .allow(&caller.id, helpers::now_ms())
        .map_err(|error| error.to_string())?;
    let said = if is_running(terminals, chats, id) {
        mailbox.put(mail).map_err(|error| error.to_string())?;
        helpers.written_to(id);
        "Sent. A running agent gets it now, or once it can take a message."
    } else {
        workspace.act(|core| peers::leave(core, &mail))?;
        "That session is closed: it gets the message when it is next opened."
    };
    drop(mailbox);
    let _ = workspace.act(|core| {
        let title = core.session(id)?.title.clone();
        core.record(
            ActivityKind::Done,
            &caller.id,
            &format!("Wrote to session: {title}"),
        )
        .map(|_| ())
    });
    let _ = app.emit("session:changed", id.to_string());
    if wake && !is_running(terminals, chats, id) {
        reopen(app, workspace, helpers, terminals, chats, &caller.id, id)
            .map_err(|error| format!("The message waits for it, but it did not open: {error}"))?;
        helpers.written_to(id);
        return Ok("Opened, with your message.".into());
    }
    Ok(said.into())
}

/// Adds a task to the caller's project, for the project's own agent.
fn add_task<R: Runtime>(
    app: &AppHandle<R>,
    workspace: &Workspace,
    caller: &Session,
    title: &str,
    details: &str,
) -> Result<String, String> {
    let key = crate::mcp::default_agent(workspace, &caller.project_id)?;
    let (agent, acp_agent, _) = crate::commands::agents::resolve(workspace, &key)?;
    let details = format!(
        "{}\n\nFound by the session “{}”.",
        details.trim(),
        caller.title
    );
    let id = workspace.act(|core| {
        let project = convoy_core::project_file::effective(core.project(&caller.project_id)?);
        let state = core.save_task(TaskInput {
            id: None,
            project_id: caller.project_id.clone(),
            spec_id: None,
            title: title.trim().to_string(),
            details,
            findings: String::new(),
            agent,
            acp_agent: acp_agent.clone(),
            mode: match project.task_mode.as_deref() {
                Some("pr") => PublishMode::Pr,
                Some("push") => PublishMode::Push,
                _ => PublishMode::None,
            },
            auto_review: project.review_auto.unwrap_or(true),
            skills: None,
        })?;
        Ok(state
            .tasks
            .last()
            .map(|task| task.id.clone())
            .unwrap_or_default())
    })?;
    let _ = app.emit("session:changed", caller.id.clone());
    Ok(id)
}

/// Starts the project's reviewer on the caller's work, told to send its
/// findings back.
fn request_review<R: Runtime>(
    app: &AppHandle<R>,
    workspace: &Workspace,
    terminals: &Terminals,
    chats: &Arc<Chats>,
    caller: &Session,
) -> Result<String, String> {
    let alive = crate::chat::running_ids(terminals, chats);
    let history = convoy_core::history::History::new(workspace.storage.history());
    let input = workspace.act(|core| {
        convoy_core::ensure!(
            peers::may_delegate(core, caller),
            "This session's own work is not something to review."
        );
        let (_, task) = peers::part(core, caller);
        convoy_core::ensure!(
            !task.is_some_and(|task| task.auto_review),
            "Your task is reviewed by itself once you report the build done."
        );
        convoy_core::ensure!(
            !core.state().sessions.iter().any(|session| {
                session.review_of.as_deref() == Some(caller.id.as_str())
                    && alive.contains(&session.id)
            }),
            "A reviewer is already on it."
        );
        let output = history.read(&caller.id).unwrap_or_default();
        let brief = convoy_core::review::brief(core, &caller.id, &output)?;
        let prompt = format!(
            "The session you review asked for this. When you finish, send it your findings with message_session (session {}), numbered, each with where it is and how to reproduce it, or that you found none.\n\n{brief}",
            caller.id
        );
        let prompt = convoy_core::json::head(&prompt, 32_000).to_string();
        convoy_core::review::handoff(core, &caller.id, prompt)
    })?;
    let mut input = input;
    input.skills = crate::skills::with_skills(&workspace.storage, |store| {
        Ok(store.defaults(&caller.project_id, Some(input.agent)))
    })?;
    let id = workspace.act(|core| {
        let state = core.add_session(input)?;
        let id = state
            .sessions
            .last()
            .map(|session| session.id.clone())
            .unwrap_or_default();
        core.set_session_view(&id, "chat")?;
        Ok(id)
    })?;
    crate::chat::start_chat(app, &id, workspace, terminals, chats)?;
    let _ = app.emit("session:changed", id.clone());
    Ok(id)
}

/// Starts the thread that hands messages over. Apart from the one that
/// answers requests: a terminal is watched for a moment to see that it took
/// the text.
pub fn start_post<R: Runtime>(app: AppHandle<R>) {
    std::thread::Builder::new()
        .name("convoy-post".into())
        .spawn(move || loop {
            post_once(&app);
            std::thread::sleep(POLL);
        })
        .ok();
}

/// Hands over every message that can be now.
pub fn post_once<R: Runtime>(app: &AppHandle<R>) {
    let (Some(workspace), Some(helpers), Some(terminals), Some(chats)) = (
        app.try_state::<Workspace>(),
        app.try_state::<Helpers>(),
        app.try_state::<Arc<Terminals>>(),
        app.try_state::<Arc<Chats>>(),
    ) else {
        return;
    };
    let due = match helpers.mailbox.lock() {
        Ok(mailbox) => mailbox.due(helpers::now_ms()),
        Err(_) => return,
    };
    if due.is_empty() {
        return;
    }
    let states = states(app);
    for mail in due {
        let over = hand_over(&workspace, &terminals, &chats, &states, &mail);
        if let Ok(mut mailbox) = helpers.mailbox.lock() {
            if over {
                mailbox.remove(&mail.code);
            } else {
                mailbox.postpone(&mail.code, helpers::now_ms() + RETRY_MS);
            }
        }
    }
}

/// Whether the message is off our hands. An agent that waits for the person
/// is not written to: in a terminal, the text would answer its question.
fn hand_over(
    workspace: &Workspace,
    terminals: &Terminals,
    chats: &Chats,
    states: &HashMap<String, String>,
    mail: &Mail,
) -> bool {
    if chats.running(&mail.to) {
        if chats.approvals().iter().any(|item| item.id == mail.to) {
            return false;
        }
        return chats.send(&mail.to, &mail.text, &[]).is_ok();
    }
    if terminals.running(&mail.to) {
        if states.get(&mail.to).map(String::as_str) == Some("waiting") {
            return false;
        }
        let text = convoy_core::history::plain(&mail.text).replace('\r', "");
        return matches!(
            terminals.submit(&mail.to, &text, &mail.mark(), ECHO),
            Ok(Submitted::Sent)
        );
    }
    // It closed meanwhile. One that is gone or archived takes nothing.
    let _ = workspace.act(|core| {
        if core.session(&mail.to)?.is_archived() {
            return Ok(());
        }
        peers::leave(core, mail)
    });
    true
}

/// Starts a stopped session again for a supervisor, the way the window would
/// show it: in its terminal or as a chat.
fn resume<R: Runtime>(
    app: &AppHandle<R>,
    workspace: &Workspace,
    helpers: &Helpers,
    terminals: &Arc<Terminals>,
    chats: &Arc<Chats>,
    caller: &convoy_core::model::Session,
    id: &str,
) -> Result<(), String> {
    let alive = crate::chat::running_ids(terminals, chats);
    workspace.act(|core| {
        supervising(caller)?;
        let session = target(core, caller, id)?;
        // One of its own helpers counts against the limit, as a spawn does.
        if session.parent_id.as_deref() == Some(caller.id.as_str()) {
            let running = children(core, &caller.id)
                .iter()
                .filter(|child| alive.contains(&child.id) && helpers.status(&child.id, true).busy())
                .count();
            if running >= helpers::MAX_RUNNING {
                return Err(convoy_core::ConvoyError::message(format!(
                    "{} helpers are already running. Wait for one to finish first.",
                    helpers::MAX_RUNNING
                )));
            }
        }
        Ok(())
    })?;
    reopen(app, workspace, helpers, terminals, chats, &caller.id, id)
}

/// Opens a closed session again for another one.
fn reopen<R: Runtime>(
    app: &AppHandle<R>,
    workspace: &Workspace,
    helpers: &Helpers,
    terminals: &Arc<Terminals>,
    chats: &Arc<Chats>,
    by: &str,
    id: &str,
) -> Result<(), String> {
    let chat = workspace.act(|core| Ok(core.session(id)?.shown_as(core.settings()) == "chat"))?;
    if is_running(terminals, chats, id) {
        return Err("This session is already running.".into());
    }
    // Its worktree may have gone while it was idle.
    crate::cleanup::restore(app, id)?;
    if chat {
        crate::chat::start_chat(app, id, workspace, terminals, chats)?;
    } else {
        // The window takes the terminal to its own size when it shows it.
        crate::commands::session::start_terminal(
            app,
            id,
            COLUMNS,
            ROWS,
            workspace,
            terminals,
            chats,
            Some(helpers),
        )?;
    }
    let _ = workspace.act(|core| {
        core.record(ActivityKind::Started, by, &format!("Resumed: {id}"))
            .map(|_| ())
    });
    let _ = app.emit("session:changed", id.to_string());
    Ok(())
}

/// Types a message into a running session and sends it.
fn send(
    workspace: &Workspace,
    terminals: &Terminals,
    chats: &Chats,
    caller: &convoy_core::model::Session,
    id: &str,
    text: &str,
) -> Result<(), String> {
    let text = workspace.act(|core| {
        supervising(caller)?;
        target(core, caller, id)?;
        helpers::message(text).map(str::to_string)
    })?;
    if chats.running(id) {
        return chats.send(id, &text, &[]);
    }
    if !terminals.running(id) {
        return Err("This session is not running. Resume it first.".into());
    }
    let payload = convoy_core::history::paste(&text, true).map_err(|error| error.to_string())?;
    terminals.write(id, &payload)
}

/// The helper's last answer: what this app saw last, else its transcript.
fn output_of(workspace: &Workspace, helpers: &Helpers, id: &str) -> Result<String, String> {
    let storage = workspace.storage.clone();
    let from_transcript = || -> Result<Option<String>, String> {
        let source =
            workspace.act(|core| convoy_core::chat::history::source(core, &storage, id))?;
        Ok(source
            .and_then(|source| helpers::last_answer(&convoy_core::chat::history::read(&source))))
    };
    let text = match helpers.last_text(id) {
        Some(text) => Some(text),
        None => from_transcript()?,
    };
    text.ok_or_else(|| "This session has not answered yet.".to_string())
}

/// Creates the helper, gives it its worktree when asked, and starts it, as a
/// chat or in a terminal, with the prompt as its first message.
#[allow(clippy::too_many_arguments)]
fn spawn_helper<R: Runtime>(
    app: &AppHandle<R>,
    workspace: &Workspace,
    helpers: &Helpers,
    terminals: &Arc<Terminals>,
    chats: &Arc<Chats>,
    caller: &convoy_core::model::Session,
    spawn: &helpers::Spawn,
) -> Result<String, String> {
    let alive: Vec<String> = crate::chat::running_ids(terminals, chats);
    let plan = workspace.act(|core| {
        // Working ones count. A helper whose turn ended keeps its process
        // for a follow-up but is not using the agent.
        let running = children(core, &caller.id)
            .iter()
            .filter(|session| {
                alive.contains(&session.id) && helpers.status(&session.id, true).busy()
            })
            .count();
        plan_spawn(core, caller, spawn, running)
    })?;
    // The automatic skills, and any the manager named.
    let mut plan = plan;
    plan.session.skills = crate::skills::with_skills(&workspace.storage, |store| {
        let mut ids = store.defaults(&caller.project_id, Some(plan.session.agent));
        for id in store.named(&caller.project_id, plan.session.agent, &spawn.skills)? {
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
        Ok(ids)
    })?;
    let id = workspace.act(|core| create_helper(core, &plan))?;

    if let Some(branch) = &plan.branch {
        if let Err(error) = make_worktree(app, workspace, &id, branch) {
            let _ =
                workspace.act(|core| core.remove_sessions(std::slice::from_ref(&id)).map(|_| ()));
            return Err(format!("Could not create the helper's worktree: {error}"));
        }
    }

    // Followed before it starts, so its first events are not missed.
    if let Ok(mut tracker) = helpers.tracker.lock() {
        tracker.track(&id, &caller.id);
    }
    let started = if plan.terminal {
        if let Ok(mut all) = helpers.terminal.lock() {
            all.insert(id.clone(), 0.0);
        }
        crate::commands::session::start_terminal(
            app,
            &id,
            COLUMNS,
            ROWS,
            workspace,
            terminals,
            chats,
            Some(helpers),
        )
    } else {
        crate::chat::start_chat(app, &id, workspace, terminals, chats)
    };
    if let Err(error) = started {
        if let Ok(mut tracker) = helpers.tracker.lock() {
            tracker.ended(&id, Exit::Code(1));
        }
        let _ = app.emit("session:changed", id.clone());
        return Err(format!(
            "The helper was created but could not start: {error}"
        ));
    }
    let title = plan.session.title.clone();
    let _ = workspace.act(|core| {
        core.record(
            ActivityKind::Started,
            &caller.id,
            &format!("Started helper: {title}"),
        )
        .map(|_| ())
    });
    let _ = app.emit("session:spawned", json!({ "id": id, "parent": caller.id }));
    Ok(id)
}

/// The helper's own checkout, made as the New session sheet makes one; the
/// shared files are copied, the setup command is not run unattended.
pub(crate) fn make_worktree<R: Runtime>(
    app: &AppHandle<R>,
    workspace: &Workspace,
    id: &str,
    branch: &str,
) -> Result<(), String> {
    let root = workspace.storage.worktrees();
    let plan =
        workspace.act(|core| convoy_core::worktree::plan_create(core, id, branch, &|_| false))?;
    let create = || {
        convoy_core::Git::default()
            .create_worktree_from(
                &plan.project_path,
                &root,
                &plan.branch,
                plan.base_ref.as_deref(),
            )
            .map_err(|error| error.to_string())
    };
    let directory = match app.try_state::<Repositories>() {
        Some(repositories) => repositories.with(&plan.project_path, create)?,
        None => create()?,
    };
    workspace
        .act(|core| convoy_core::worktree::record_create(core, id, &directory, &plan.branch))?;
    if !plan.shared_paths.is_empty() {
        let _ = convoy_core::worktree::setup(
            &plan.project_path,
            &directory,
            &plan.shared_paths,
            None,
            &convoy_core::StdRunner,
        );
    }
    Ok(())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::chat::FakeAgent;
    use convoy_core::helpers::cli::{self, Timing};
    use convoy_core::helpers::{HelperStatus, Spawn};
    use convoy_core::model::Agent;
    use convoy_core::workspace::{NewSession, SettingsPatch};
    use convoy_core::{Storage, Workspace as CoreWorkspace};
    use std::time::Instant;

    /// A Claude chat that answers its first message from a recording and ends.
    fn answering_agent(dir: &Path) -> (String, Vec<String>) {
        let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join(
            "../../linux/crates/convoy-core/tests/fixtures/chat/claude/approval-allow.ndjson",
        );
        let lines: Vec<String> = std::fs::read_to_string(fixture)
            .unwrap()
            .lines()
            .filter_map(|line| {
                let record: serde_json::Value = serde_json::from_str(line).ok()?;
                (record["dir"] == "in").then(|| record["msg"].to_string())
            })
            .collect();
        let file = dir.join("claude.ndjson");
        std::fs::write(&file, lines.join("\n") + "\n").unwrap();
        (
            "/bin/sh".into(),
            vec![
                "-c".into(),
                format!(
                    "read -r first; read -r turn; cat '{}'; exit 0",
                    file.display()
                ),
            ],
        )
    }

    struct World {
        _root: tempfile::TempDir,
        app: tauri::App<tauri::test::MockRuntime>,
        storage: Storage,
        manager: String,
        token: String,
    }

    fn world() -> World {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("project");
        std::fs::create_dir_all(&project).unwrap();
        let storage = Storage::new(root.path().join("state"));
        let manager = {
            let mut core = CoreWorkspace::load(storage.workspace_file()).unwrap();
            core.save_settings(SettingsPatch {
                // Nothing outside the fixture is touched.
                auto_trust: Some(false),
                status_hooks: Some(false),
                chat_view: Some(true),
                ..Default::default()
            })
            .unwrap();
            core.add_project(&project).unwrap();
            let project_id = core.state().projects[0].id.clone();
            core.add_session(NewSession::new(project_id, Agent::Claude, "Lead"))
                .unwrap();
            let id = core.state().sessions[0].id.clone();
            core.set_session_manager(&id, true).unwrap();
            id
        };
        let app = tauri::test::mock_app();
        app.manage(Workspace::at(storage.clone()));
        app.manage(Arc::new(Terminals::new()));
        app.manage(Arc::new(Chats::new()));
        app.manage(Helpers::with_bin("/opt/convoy".into()));
        app.manage(FakeAgent::default());
        *app.state::<FakeAgent>().0.lock().unwrap() = answering_agent(root.path());
        let token = app
            .state::<Helpers>()
            .launch_for(&app.state::<Workspace>(), &manager)
            .unwrap()
            .token;
        World {
            _root: root,
            app,
            storage,
            manager,
            token,
        }
    }

    /// Writes a request as the command line does and answers it as the
    /// poller does.
    fn ask(world: &World, token: &str, command: Command) -> Response {
        let dir = helpers::requests_dir(&world.storage);
        let request = Request::new(&world.manager, token, command);
        helpers::write_request(&dir, &request).unwrap();
        poll_once(world.app.handle(), false);
        assert!(helpers::pending(&dir).is_empty(), "the request was handled");
        helpers::take_result(&dir, &request.id).expect("a result")
    }

    fn until(what: &str, mut ready: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(15);
        while !ready() {
            assert!(Instant::now() < deadline, "timed out waiting for {what}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// The whole pipeline with a stand-in agent: a spawn creates the helper
    /// under its manager and starts it as a chat with the prompt; status
    /// follows its turn to done; output is its last answer; the activity
    /// says so. A wrong secret gets nothing.
    #[test]
    fn a_manager_spawns_waits_for_and_reads_a_helper() {
        let world = world();
        let refused = ask(&world, "wrong", Command::List);
        assert!(!refused.ok);
        assert!(refused
            .error
            .unwrap()
            .contains("does not know this session"));

        let spawned = ask(
            &world,
            &world.token,
            Command::Spawn(Spawn {
                agent: "claude".into(),
                title: Some("Write the file".into()),
                prompt: "Create a file named claude.txt".into(),
                ..Default::default()
            }),
        );
        assert!(spawned.ok, "{:?}", spawned.error);
        let child = spawned.value["id"].as_str().unwrap().to_string();

        let workspace = world.app.state::<Workspace>();
        let (parent, view, started) = workspace
            .with(|core| {
                let session = core.session(&child).unwrap();
                Ok((
                    session.parent_id.clone(),
                    session.view.clone(),
                    session.started,
                ))
            })
            .unwrap();
        assert_eq!(parent.as_deref(), Some(world.manager.as_str()));
        assert_eq!(view.as_deref(), Some("chat"));
        assert!(started);

        until("the helper's turn to end", || {
            let status = ask(
                &world,
                &world.token,
                Command::Status {
                    ids: vec![child.clone()],
                },
            );
            status.value[0]["status"] == "done"
        });
        let list = ask(&world, &world.token, Command::List);
        let views: Vec<HelperView> = serde_json::from_value(list.value).unwrap();
        assert_eq!(views.len(), 1);
        assert_eq!(
            (views[0].title.as_str(), views[0].agent.as_str()),
            ("Write the file", "claude")
        );
        assert_eq!(views[0].status, HelperStatus::Done);

        let output = ask(&world, &world.token, Command::Output { id: child.clone() });
        assert!(output.ok, "{:?}", output.error);
        assert!(!output.value["text"].as_str().unwrap().is_empty());

        // Only its own helpers.
        let other = ask(
            &world,
            &world.token,
            Command::Output {
                id: world.manager.clone(),
            },
        );
        assert!(!other.ok);

        let chats = world.app.state::<Arc<Chats>>();
        until("the helper to exit", || !chats.running(&child));
        let details: Vec<String> = workspace
            .with(|core| {
                Ok(core
                    .state()
                    .activity
                    .iter()
                    .map(|event| event.detail.clone())
                    .collect())
            })
            .unwrap();
        assert!(
            details
                .iter()
                .any(|detail| detail == "Started helper: Write the file"),
            "{details:?}"
        );
        assert!(
            details
                .iter()
                .any(|detail| detail == "Helper finished: Write the file"),
            "{details:?}"
        );
    }

    /// A helper in a terminal sends no chat events: what its hooks write says
    /// that it asks something, goes on and has finished, and a message to it
    /// starts the next turn.
    #[test]
    fn a_terminal_helper_is_followed_through_its_hooks() {
        let world = world();
        let workspace = world.app.state::<Workspace>();
        workspace
            .act(|core| {
                core.save_settings(SettingsPatch {
                    status_hooks: Some(true),
                    ..Default::default()
                })
                .map(|_| ())
            })
            .unwrap();
        *world.app.state::<FakeAgent>().0.lock().unwrap() =
            ("/bin/sh".into(), vec!["-c".into(), "exec cat".into()]);
        let spawned = ask(
            &world,
            &world.token,
            Command::Spawn(Spawn {
                agent: "claude".into(),
                prompt: "Publish page.html".into(),
                terminal: true,
                ..Default::default()
            }),
        );
        assert!(spawned.ok, "{:?}", spawned.error);
        let child = spawned.value["id"].as_str().unwrap().to_string();
        let terminals = world.app.state::<Arc<Terminals>>();
        assert!(terminals.running(&child));
        assert!(!world.app.state::<Arc<Chats>>().running(&child));

        let status = || {
            let command = Command::Status {
                ids: vec![child.clone()],
            };
            ask(&world, &world.token, command).value[0]["status"].clone()
        };
        let output = convoy_core::telemetry::output_path(&world.storage.telemetry(), &child);
        let report = |event: &str| {
            // Reports are told apart by their time.
            std::thread::sleep(Duration::from_millis(5));
            let payload = json!({ "hook_event_name": event }).to_string();
            convoy_core::telemetry::hook::run(&output, &mut payload.as_bytes());
        };
        assert_eq!(status(), "running");
        report("PermissionRequest");
        assert_eq!(status(), "waiting");
        report("UserPromptSubmit");
        assert_eq!(status(), "running");
        report("Stop");
        assert_eq!(status(), "done");

        let sent = ask(
            &world,
            &world.token,
            Command::Message {
                id: child.clone(),
                text: "Change the title".into(),
                wake: true,
            },
        );
        assert!(sent.ok, "{:?}", sent.error);
        assert_eq!(status(), "running", "not the last turn's end");
        report("Stop");
        assert_eq!(status(), "done");

        terminals.stop(&child);
        until("the stop", || !terminals.running(&child));
        assert_eq!(status(), "done");
    }

    /// Four helpers may run at once; a fifth waits its turn. A stopped one
    /// reports as stopped.
    #[test]
    fn a_manager_runs_at_most_four_helpers() {
        let world = world();
        *world.app.state::<FakeAgent>().0.lock().unwrap() = (
            "/bin/sh".into(),
            vec!["-c".into(), "exec cat > /dev/null".into()],
        );
        let spawn = || {
            ask(
                &world,
                &world.token,
                Command::Spawn(Spawn {
                    agent: "codex".into(),
                    prompt: "Work for ever".into(),
                    ..Default::default()
                }),
            )
        };
        let ids: Vec<String> = (0..4)
            .map(|_| {
                let response = spawn();
                assert!(response.ok, "{:?}", response.error);
                response.value["id"].as_str().unwrap().to_string()
            })
            .collect();
        let fifth = spawn();
        assert!(fifth.error.unwrap().contains("already running"));

        let status = ask(&world, &world.token, Command::Status { ids: ids.clone() });
        assert!(status
            .value
            .as_array()
            .unwrap()
            .iter()
            .all(|item| item["status"] == "running"));

        let chats = world.app.state::<Arc<Chats>>();
        chats.stop(&ids[0]);
        until("the stop", || !chats.running(&ids[0]));
        let status = ask(
            &world,
            &world.token,
            Command::Status {
                ids: vec![ids[0].clone()],
            },
        );
        assert_eq!(status.value[0]["status"], "stopped");
        assert!(spawn().ok, "room for one more");
        for id in chats.ids() {
            chats.stop(&id);
        }
        until("every stop", || chats.ids().is_empty());
    }

    /// A supervisor sees the other sessions, starts a stopped one again,
    /// writes to it once it runs, and starts a project's queue. A manager
    /// that is not one gets none of it.
    #[test]
    fn a_supervisor_resumes_and_writes_to_another_session() {
        let world = world();
        *world.app.state::<FakeAgent>().0.lock().unwrap() = (
            "/bin/sh".into(),
            vec!["-c".into(), "exec cat > /dev/null".into()],
        );
        let workspace = world.app.state::<Workspace>();
        let (worker, project) = workspace
            .act(|core| {
                let project = core.state().projects[0].id.clone();
                core.add_session(NewSession::new(project.clone(), Agent::Codex, "Worker"))?;
                let id = core.state().sessions.last().unwrap().id.clone();
                core.set_session_view(&id, "chat")?;
                Ok((id, project))
            })
            .unwrap();
        let resume = || Command::Resume { id: worker.clone() };
        let send = || Command::Send {
            id: worker.clone(),
            text: "Go on".into(),
        };

        let refused = ask(&world, &world.token, Command::Overview { project: None });
        assert!(refused.error.unwrap().contains("not a supervisor"));
        assert!(!ask(&world, &world.token, resume()).ok);

        workspace
            .act(|core| {
                core.set_session_supervisor(&world.manager, true)
                    .map(|_| ())
            })
            .unwrap();
        let seen = ask(&world, &world.token, Command::Overview { project: None });
        assert!(seen.ok, "{:?}", seen.error);
        let sessions = seen.value["sessions"].as_array().unwrap();
        assert_eq!(sessions.len(), 1, "not the supervisor itself");
        assert_eq!(sessions[0]["title"], "Worker");
        assert_eq!(sessions[0]["running"], false);

        let early = ask(&world, &world.token, send());
        assert!(early.error.unwrap().contains("not running"));
        let itself = ask(
            &world,
            &world.token,
            Command::Resume {
                id: world.manager.clone(),
            },
        );
        assert!(itself.error.unwrap().contains("itself"));

        let resumed = ask(&world, &world.token, resume());
        assert!(resumed.ok, "{:?}", resumed.error);
        let chats = world.app.state::<Arc<Chats>>();
        assert!(chats.running(&worker));
        let again = ask(&world, &world.token, resume());
        assert!(again.error.unwrap().contains("already running"));
        let sent = ask(&world, &world.token, send());
        assert!(sent.ok, "{:?}", sent.error);
        let seen = ask(&world, &world.token, Command::Overview { project: None });
        assert_eq!(seen.value["sessions"][0]["running"], true);

        let queue = ask(
            &world,
            &world.token,
            Command::Queue {
                project: project.clone(),
                run: true,
            },
        );
        assert!(queue.ok, "{:?}", queue.error);
        let missing = ask(
            &world,
            &world.token,
            Command::Queue {
                project: "missing".into(),
                run: true,
            },
        );
        assert!(!missing.ok);

        for id in chats.ids() {
            chats.stop(&id);
        }
        until("every stop", || chats.ids().is_empty());
    }

    /// Sessions of one project reach each other without being marked for it:
    /// a message to a closed one waits, or opens it; a running one is
    /// written to, but not while it waits for the person; a review asked for
    /// starts one reviewer.
    #[test]
    fn sessions_reach_each_other_by_default() {
        let world = world();
        *world.app.state::<FakeAgent>().0.lock().unwrap() = (
            "/bin/sh".into(),
            vec!["-c".into(), "exec cat > /dev/null".into()],
        );
        let workspace = world.app.state::<Workspace>();
        let other = workspace
            .act(|core| {
                core.set_session_manager(&world.manager, false)?;
                let project = core.state().projects[0].id.clone();
                core.add_session(NewSession::new(project, Agent::Claude, "Web"))?;
                let id = core.state().sessions.last().unwrap().id.clone();
                core.set_session_view(&id, "chat")?;
                Ok(id)
            })
            .unwrap();
        let write = |text: &str, wake: bool| {
            ask(
                &world,
                &world.token,
                Command::Message {
                    id: other.clone(),
                    text: text.into(),
                    wake,
                },
            )
        };

        let seen = ask(&world, &world.token, Command::Peers);
        assert_eq!(seen.value[0]["title"], "Web", "{:?}", seen.error);
        assert_eq!(seen.value[0]["state"], "not_started");
        assert!(write("Hi", true).error.unwrap().contains("not started"));

        // Started and closed: the message waits in its record.
        workspace
            .act(|core| {
                let id = other.clone();
                core.update(move |state| {
                    let session = state.sessions.iter_mut().find(|s| s.id == id).unwrap();
                    session.started = true;
                    Ok(())
                })
                .map(|_| ())
            })
            .unwrap();
        let waits = write("Which port?", false);
        assert!(waits.value.as_str().unwrap().contains("next opened"));
        let chats = world.app.state::<Arc<Chats>>();
        assert!(!chats.running(&other));
        let left = |id: &str| {
            workspace
                .act(|core| Ok(core.session(id)?.resume_prompt.clone()))
                .unwrap()
        };
        assert!(left(&other).unwrap().contains("Which port?"));

        // Woken: it starts with both, once.
        let woken = write("And the host?", true);
        assert!(woken.ok, "{:?}", woken.error);
        assert!(chats.running(&other));
        assert!(left(&other).is_none(), "handed over as it opened");

        // Running: handed over by the post.
        assert!(write("Thanks to you I know", false).ok);
        let waiting = || {
            let helpers = world.app.state::<Helpers>();
            let mailbox = helpers.mailbox.lock().unwrap();
            mailbox.due(u64::MAX).len()
        };
        assert_eq!(waiting(), 1);
        post_once(world.app.handle());
        assert_eq!(waiting(), 0);

        let task = ask(
            &world,
            &world.token,
            Command::Task {
                title: "Rate limit".into(),
                details: "The login has none.".into(),
            },
        );
        assert!(task.ok, "{:?}", task.error);
        let details = workspace
            .act(|core| Ok(core.state().tasks[0].details.clone()))
            .unwrap();
        assert!(details.contains("Found by the session “Lead”"), "{details}");

        let review = ask(&world, &world.token, Command::Review);
        assert!(review.ok, "{:?}", review.error);
        let reviewer = review.value["id"].as_str().unwrap().to_string();
        let prompt = workspace
            .act(|core| Ok(core.session(&reviewer)?.prompt.clone()))
            .unwrap();
        assert!(prompt.contains(&format!("message_session (session {})", world.manager)));
        let again = ask(&world, &world.token, Command::Review);
        assert!(again.error.unwrap().contains("already on it"));

        // Turned off in Settings: nothing of it.
        workspace
            .act(|core| {
                core.save_settings(SettingsPatch {
                    connect_sessions: Some(false),
                    ..Default::default()
                })
                .map(|_| ())
            })
            .unwrap();
        assert!(!ask(&world, &world.token, Command::Peers).ok);

        for id in chats.ids() {
            chats.stop(&id);
        }
        until("every stop", || chats.ids().is_empty());
    }

    /// The command line itself, in a thread of its own, against the poller:
    /// files out, files back, the exit codes it promises.
    #[test]
    fn the_command_line_reaches_the_running_app() {
        let world = world();
        let dir = helpers::requests_dir(&world.storage);
        let done = Arc::new(std::sync::atomic::AtomicBool::new(false));
        // The heartbeat is there before the first command looks for it.
        poll_once(world.app.handle(), true);
        let poller = {
            let app = world.app.handle().clone();
            let done = done.clone();
            std::thread::spawn(move || {
                while !done.load(std::sync::atomic::Ordering::Relaxed) {
                    poll_once(&app, false);
                    std::thread::sleep(Duration::from_millis(20));
                }
            })
        };
        let env = |key: &str| match key {
            helpers::ENV_SESSION => Some(world.manager.clone()),
            helpers::ENV_TOKEN => Some(world.token.clone()),
            helpers::ENV_REQUESTS => Some(dir.to_string_lossy().into_owned()),
            _ => None,
        };
        let timing = Timing {
            poll: Duration::from_millis(10),
            wait_step: Duration::from_millis(50),
            ..Default::default()
        };
        let run = |args: &[&str]| {
            let args: Vec<String> = args.iter().map(|arg| arg.to_string()).collect();
            let (mut out, mut err) = (Vec::new(), Vec::new());
            let code = cli::run_with(&args, &env, &mut out, &mut err, &timing);
            (
                code,
                String::from_utf8(out).unwrap(),
                String::from_utf8(err).unwrap(),
            )
        };
        let (code, out, err) = run(&["spawn", "--agent", "claude", "--prompt", "Say hi"]);
        assert_eq!(code, 0, "{err}");
        let child = out.trim().to_string();
        let (code, out, _) = run(&["wait", &child, "--timeout", "20"]);
        assert_eq!(code, 0, "{out}");
        let line: serde_json::Value = serde_json::from_str(out.trim()).unwrap();
        assert_eq!(line["id"], child.as_str());
        assert_eq!(line["status"], "done");
        assert_eq!(line["title"], "Say hi");
        let (code, out, _) = run(&["output", &child]);
        assert_eq!(code, 0);
        assert!(!out.trim().is_empty());
        let (code, _, err) = run(&["spawn", "--agent", "gemini", "--prompt", "x"]);
        assert_eq!(
            (code, err.trim()),
            (1, "convoy: Unknown agent. Use claude, codex or acp:<id>.")
        );
        done.store(true, std::sync::atomic::Ordering::Relaxed);
        poller.join().unwrap();
    }

    /// Two real agents of one project, neither marked in any way nor allowed
    /// to skip approvals: the one in a chat finds the one in a terminal and
    /// writes to it; that one gets the message typed in and answers with its
    /// own tool. Spends a little of both subscriptions, so only when asked,
    /// in a folder both agents already trust, with a clean environment:
    ///
    ///     cargo build && CONVOY_REAL_FOLDER=… cargo test real_sessions -- --ignored --nocapture --test-threads=1
    #[test]
    #[ignore = "talks to the real Claude Code and Codex"]
    fn real_sessions_claude_writes_to_codex_in_a_terminal() {
        real_exchange(Agent::Claude, Agent::Codex);
    }

    #[test]
    #[ignore = "talks to the real Claude Code and Codex"]
    fn real_sessions_codex_writes_to_claude_in_a_terminal() {
        real_exchange(Agent::Codex, Agent::Claude);
    }

    fn real_exchange(asks: Agent, answers: Agent) {
        use tauri::Listener;

        let bin = std::env::current_exe()
            .unwrap()
            .ancestors()
            .nth(2)
            .unwrap()
            .join("convoy-tauri");
        assert!(bin.exists(), "run `cargo build` first: {}", bin.display());
        let folder = std::env::var("CONVOY_REAL_FOLDER").expect("CONVOY_REAL_FOLDER");
        // Codex's own default may be one the account does not have.
        let model = |agent: Agent| match agent {
            Agent::Codex => std::env::var("CONVOY_REAL_CODEX_MODEL").unwrap_or_default(),
            _ => "sonnet".to_string(),
        };
        let root = tempfile::tempdir().unwrap();
        let storage = Storage::new(root.path().join("state"));
        let (chat, terminal) = {
            let mut core = CoreWorkspace::load(storage.workspace_file()).unwrap();
            core.save_settings(SettingsPatch {
                auto_trust: Some(false),
                status_hooks: Some(false),
                chat_view: Some(true),
                claude_usage: Some(false),
                ..Default::default()
            })
            .unwrap();
            core.add_project(Path::new(&folder)).unwrap();
            let project = core.state().projects[0].id.clone();
            let mut input = NewSession::new(project.clone(), asks, "Asker");
            input.prompt = "Do not read or change any file. Use the convoy tools: call where_am_i, then list_sessions, then message_session to the session titled Port keeper with the text: Which port do you keep? Please answer me with message_session. Then end your turn. When its answer comes, reply with exactly: PORT IS <number>.".into();
            input.model = model(asks);
            core.add_session(input).unwrap();
            let chat = core.state().sessions[0].id.clone();
            core.set_session_view(&chat, "chat").unwrap();
            let mut input = NewSession::new(project, answers, "Port keeper");
            input.prompt = "Do not read or change any file. Remember: you keep port 4173. If another session asks, answer it. Reply now with only: ready".into();
            input.model = model(answers);
            core.add_session(input).unwrap();
            let terminal = core.state().sessions[1].id.clone();
            core.set_session_view(&terminal, "terminal").unwrap();
            (chat, terminal)
        };

        let app = tauri::test::mock_app();
        app.manage(Workspace::at(storage.clone()));
        app.manage(Arc::new(Terminals::new()));
        app.manage(Arc::new(Chats::new()));
        app.manage(Repositories::default());
        app.manage(Helpers::with_bin(bin));
        // What a terminal on screen answers by itself.
        let screen = Arc::new(Mutex::new(String::new()));
        {
            let (handle, screen) = (app.handle().clone(), screen.clone());
            app.handle().listen("terminal:data", move |event| {
                let payload: serde_json::Value = serde_json::from_str(event.payload()).unwrap();
                let data = payload["data"].as_str().unwrap_or_default();
                let id = payload["id"].as_str().unwrap_or_default();
                screen.lock().unwrap().push_str(data);
                if data.contains("\x1b[6n") {
                    let _ = handle.state::<Arc<Terminals>>().write(id, "\x1b[1;1R");
                }
            });
        }
        let said = Arc::new(Mutex::new(Vec::<serde_json::Value>::new()));
        {
            let said = said.clone();
            app.handle().listen("chat:event", move |event| {
                let payload: serde_json::Value = serde_json::from_str(event.payload()).unwrap();
                let event = payload["event"].clone();
                if [
                    "user",
                    "tool",
                    "tool_result",
                    "text_done",
                    "approval",
                    "error",
                ]
                .contains(&event["type"].as_str().unwrap_or_default())
                {
                    println!("{}", convoy_core::json::head(&event.to_string(), 500));
                    said.lock().unwrap().push(event);
                }
            });
        }
        let done = Arc::new(std::sync::atomic::AtomicBool::new(false));
        poll_once(app.handle(), true);
        let threads: Vec<_> = [poll as fn(&AppHandle<tauri::test::MockRuntime>), post_once]
            .into_iter()
            .map(|turn| {
                let (app, done) = (app.handle().clone(), done.clone());
                std::thread::spawn(move || {
                    while !done.load(std::sync::atomic::Ordering::Relaxed) {
                        turn(&app);
                        std::thread::sleep(Duration::from_millis(300));
                    }
                })
            })
            .collect();

        let workspace = app.state::<Workspace>();
        let terminals = app.state::<Arc<Terminals>>();
        let chats = app.state::<Arc<Chats>>();
        let helpers = app.state::<Helpers>();
        crate::commands::session::start_terminal(
            app.handle(),
            &terminal,
            140,
            45,
            &workspace,
            &terminals,
            &chats,
            Some(&helpers),
        )
        .unwrap();
        std::thread::sleep(Duration::from_secs(25));
        crate::chat::start_chat(app.handle(), &chat, &workspace, &terminals, &chats).unwrap();

        let started = Instant::now();
        let answered = || {
            said.lock().unwrap().iter().any(|event| {
                event["type"] == "text_done"
                    && event["text"]
                        .as_str()
                        .is_some_and(|text| text.contains("PORT IS 4173"))
            })
        };
        while started.elapsed() < Duration::from_secs(240) && !answered() {
            std::thread::sleep(Duration::from_millis(500));
        }
        let ok = answered();
        let asked = said
            .lock()
            .unwrap()
            .iter()
            .any(|event| event["type"] == "approval");
        if !ok {
            let screen = convoy_core::history::plain(&screen.lock().unwrap());
            println!(
                "--- terminal ---\n{}",
                convoy_core::json::tail(&screen, 5_000)
            );
        }
        done.store(true, std::sync::atomic::Ordering::Relaxed);
        for thread in threads {
            thread.join().unwrap();
        }
        terminals.stop(&terminal);
        chats.stop(&chat);
        until("both to stop", || {
            !terminals.running(&terminal) && !chats.running(&chat)
        });
        assert!(ok, "the answer never came");
        assert!(!asked, "Convoy's own tools need no approval");
    }

    fn poll(app: &AppHandle<tauri::test::MockRuntime>) {
        poll_once(app, false);
    }

    /// A real Claude Code helper in a terminal has the artifact tools a chat
    /// lacks, its hooks say when it is done, and its answer is read from its
    /// transcript. Publishes nothing. In a folder Claude already trusts, with
    /// a clean environment:
    ///
    ///     cargo build && CONVOY_REAL_FOLDER=… cargo test real_terminal_helper -- --ignored --nocapture
    #[test]
    #[ignore = "talks to the real Claude Code"]
    fn real_terminal_helper_has_the_artifact_tools() {
        use tauri::Listener;

        let bin = std::env::current_exe()
            .unwrap()
            .ancestors()
            .nth(2)
            .unwrap()
            .join("convoy-tauri");
        assert!(bin.exists(), "run `cargo build` first: {}", bin.display());
        let folder = std::env::var("CONVOY_REAL_FOLDER").expect("CONVOY_REAL_FOLDER");
        let root = tempfile::tempdir().unwrap();
        let storage = Storage::new(root.path().join("state"));
        let manager = {
            let mut core = CoreWorkspace::load(storage.workspace_file()).unwrap();
            core.save_settings(SettingsPatch {
                auto_trust: Some(false),
                chat_view: Some(true),
                claude_usage: Some(false),
                ..Default::default()
            })
            .unwrap();
            core.add_project(Path::new(&folder)).unwrap();
            let project = core.state().projects[0].id.clone();
            core.add_session(NewSession::new(project, Agent::Claude, "Lead"))
                .unwrap();
            core.state().sessions[0].id.clone()
        };
        let app = tauri::test::mock_app();
        app.manage(Workspace::at(storage.clone()));
        app.manage(Arc::new(Terminals::new()));
        app.manage(Arc::new(Chats::new()));
        app.manage(Helpers::with_bin(bin));
        let screen = Arc::new(Mutex::new(String::new()));
        {
            let screen = screen.clone();
            app.handle().listen("terminal:data", move |event| {
                let payload: serde_json::Value = serde_json::from_str(event.payload()).unwrap();
                let data = payload["data"].as_str().unwrap_or_default();
                screen.lock().unwrap().push_str(data);
            });
        }
        let token = app
            .state::<Helpers>()
            .launch_for(&app.state::<Workspace>(), &manager)
            .unwrap()
            .token;
        let world = World {
            _root: root,
            app,
            storage,
            manager,
            token,
        };
        let spawned = ask(
            &world,
            &world.token,
            Command::Spawn(Spawn {
                agent: "claude".into(),
                model: Some("sonnet".into()),
                terminal: true,
                prompt: "Do not call any tool and publish nothing. Look at the names of your tools, those not loaded yet included. If one of them publishes a claude.ai artifact, reply with exactly: ARTIFACTS YES <its name>. Otherwise reply with exactly: ARTIFACTS NO.".into(),
                ..Default::default()
            }),
        );
        assert!(spawned.ok, "{:?}", spawned.error);
        let child = spawned.value["id"].as_str().unwrap().to_string();
        let deadline = Instant::now() + Duration::from_secs(150);
        let status = loop {
            let ids = vec![child.clone()];
            let answer = ask(&world, &world.token, Command::Status { ids });
            let status = answer.value[0]["status"].as_str().unwrap().to_string();
            if status != "running" || Instant::now() > deadline {
                break status;
            }
            std::thread::sleep(Duration::from_millis(300));
        };
        let output = ask(&world, &world.token, Command::Output { id: child.clone() });
        world.app.state::<Arc<Terminals>>().stop(&child);
        let shown = convoy_core::history::plain(&screen.lock().unwrap());
        println!("{status}: {:?}", output.value["text"]);
        assert_eq!(status, "done", "{shown}");
        let text = output.value["text"].as_str().unwrap_or_default();
        assert!(text.contains("ARTIFACTS YES"), "{text}\n{shown}");
    }

    /// The real thing, once: a Claude manager in a chat starts a Codex helper
    /// from its own shell through the built `convoy-tauri --session …`, waits
    /// for it, reads its answer and reports it. Spends a little of both
    /// subscriptions, so it only runs when asked:
    ///
    ///     cargo build && cargo test real_manager -- --ignored --nocapture
    ///
    /// Run it with a clean environment (`env -i HOME=… PATH=… SHELL=…`) when
    /// started from inside Claude Code.
    #[test]
    #[ignore = "talks to the real Claude Code and Codex"]
    fn real_manager_spawns_waits_for_and_reads_a_codex_helper() {
        use tauri::Listener;

        let bin = std::env::current_exe()
            .unwrap()
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .join("convoy-tauri");
        assert!(bin.exists(), "run `cargo build` first: {}", bin.display());

        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("project");
        std::fs::create_dir_all(&project).unwrap();
        let storage = Storage::new(root.path().join("state"));
        let manager = {
            let mut core = CoreWorkspace::load(storage.workspace_file()).unwrap();
            core.save_settings(SettingsPatch {
                auto_trust: Some(false),
                // The hooks would run this test binary.
                status_hooks: Some(false),
                chat_view: Some(true),
                claude_usage: Some(false),
                yolo_claude: Some(true),
                yolo_codex: Some(true),
                ..Default::default()
            })
            .unwrap();
            core.add_project(&project).unwrap();
            let project_id = core.state().projects[0].id.clone();
            let mut input = NewSession::new(project_id, Agent::Claude, "Lead");
            input.prompt = "Use your helper commands. Spawn exactly one helper with --agent codex and this prompt: \
                 'Create a file named helper.txt in the current folder containing the single word ok. Then reply with exactly: wrote helper.txt'. \
                 Wait for it, read its output, and finish by replying with one line: HELPER SAID: <its output>."
                .into();
            input.model = "sonnet".into();
            core.add_session(input).unwrap();
            let id = core.state().sessions[0].id.clone();
            core.set_session_manager(&id, true).unwrap();
            core.set_session_view(&id, "chat").unwrap();
            id
        };

        let app = tauri::test::mock_app();
        app.manage(Workspace::at(storage.clone()));
        app.manage(Arc::new(Terminals::new()));
        app.manage(Arc::new(Chats::new()));
        app.manage(Repositories::default());
        app.manage(Helpers::with_bin(bin));
        let (events_in, events) = std::sync::mpsc::channel::<serde_json::Value>();
        app.handle().listen("chat:event", move |event| {
            let _ = events_in.send(serde_json::from_str(event.payload()).unwrap());
        });
        let done = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let poller = {
            let app = app.handle().clone();
            let done = done.clone();
            poll_once(&app, true);
            std::thread::spawn(move || {
                while !done.load(std::sync::atomic::Ordering::Relaxed) {
                    poll_once(&app, false);
                    std::thread::sleep(Duration::from_millis(300));
                }
            })
        };

        let workspace = app.state::<Workspace>();
        let terminals = app.state::<Arc<Terminals>>();
        let chats = app.state::<Arc<Chats>>();
        crate::chat::start_chat(app.handle(), &manager, &workspace, &terminals, &chats).unwrap();

        let started = Instant::now();
        let mut finished = None;
        let mut last_answer = String::new();
        while started.elapsed() < Duration::from_secs(900) {
            let Ok(payload) = events.recv_timeout(Duration::from_secs(5)) else {
                continue;
            };
            let id = payload["id"].as_str().unwrap_or_default().to_string();
            let who = if id == manager { "manager" } else { "helper " };
            let event = &payload["event"];
            let at = started.elapsed().as_secs();
            match event["type"].as_str().unwrap_or_default() {
                "tool" => println!("[{at:>3}s {who}] tool: {}", event["title"]),
                "tool_result" => println!(
                    "[{at:>3}s {who}] result ok={}: {}",
                    event["ok"],
                    convoy_core::json::head(event["output"].as_str().unwrap_or_default(), 300)
                ),
                "text_done" => {
                    println!("[{at:>3}s {who}] says: {}", event["text"]);
                    if id == manager {
                        last_answer = event["text"].as_str().unwrap_or_default().to_string();
                    }
                }
                "approval" => println!("[{at:>3}s {who}] APPROVAL: {}", event["title"]),
                "error" => println!("[{at:>3}s {who}] error: {}", event["message"]),
                "turn_ended" => {
                    println!("[{at:>3}s {who}] turn ended, error: {}", event["error"]);
                    if id == manager {
                        finished = Some(at);
                        break;
                    }
                }
                _ => {}
            }
        }
        println!("manager finished after {finished:?}s");

        let (helpers_made, activity) = workspace
            .with(|core| {
                Ok((
                    children(core, &manager)
                        .iter()
                        .map(|session| (session.id.clone(), session.agent, session.title.clone()))
                        .collect::<Vec<_>>(),
                    core.state()
                        .activity
                        .iter()
                        .map(|event| format!("{:?} {}: {}", event.kind, event.title, event.detail))
                        .collect::<Vec<_>>(),
                ))
            })
            .unwrap();
        println!("helpers: {helpers_made:?}");
        println!("activity (newest first):\n  {}", activity.join("\n  "));
        let written = std::fs::read_to_string(project.join("helper.txt")).unwrap_or_default();
        println!("helper.txt: {written:?}");

        for id in chats.ids() {
            chats.stop(&id);
        }
        let deadline = Instant::now() + Duration::from_secs(10);
        while !chats.ids().is_empty() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(100));
        }
        done.store(true, std::sync::atomic::Ordering::Relaxed);
        poller.join().unwrap();

        assert!(finished.is_some(), "the manager never finished its turn");
        assert_eq!(helpers_made.len(), 1, "{helpers_made:?}");
        assert_eq!(helpers_made[0].1, Agent::Codex);
        assert_eq!(written.trim(), "ok");
        assert!(last_answer.contains("HELPER SAID"), "{last_answer}");
    }
}
