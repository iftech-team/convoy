//! Manager sessions and the helpers they start.
//!
//! A session marked as a manager can start other sessions in its project from
//! its own shell — `convoy --session spawn …`, then `wait` and `output` — the
//! way a lead hands work out and collects the answers.
//!
//! Nothing here touches the network. The command line writes a request file
//! into the data folder; the running app picks it up, checks the caller's
//! secret, acts, and writes a result file next to it. The secret is made at
//! each manager launch and lives only in memory and in that agent's
//! environment, never in the workspace file, so a request can only come from
//! the agent it was given to.
//!
//! This module holds the rules: the file protocol, the checks, the limits and
//! how a helper's progress maps to what `wait` reports. The app runs them.

pub mod cli;

use crate::chat::ChatEvent;
use crate::json::utf16_len;
use crate::monitor::AgentState;
use crate::patterns::MODEL;
use crate::workspace::model::{Agent, Session, TaskStatus};
use crate::workspace::{NewSession, Workspace};
use crate::{ensure, ConvoyError, Result, Storage};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use uuid::Uuid;

/// Helpers one manager may have running at once.
pub const MAX_RUNNING: usize = 4;
/// A request or result older than this is abandoned and removed.
pub const STALE_MS: u64 = 5 * 60 * 1000;
/// The app touches its heartbeat this often or more; the command line takes
/// a heartbeat older than [`ALIVE_MS`] to mean Convoy is not running.
pub const ALIVE_MS: u64 = 10_000;
/// The protocol version a request carries.
pub const VERSION: u32 = 1;
/// The largest request file read. A prompt is at most 32,000 UTF-16 units.
const MAX_REQUEST: u64 = 512 * 1024;

pub const ENV_SESSION: &str = "CONVOY_SESSION";
pub const ENV_TOKEN: &str = "CONVOY_TOKEN";
pub const ENV_BIN: &str = "CONVOY_BIN";
/// Where requests go. Optional: without it the command line uses the default
/// data folder, which is the app's own unless a test moved it.
pub const ENV_REQUESTS: &str = "CONVOY_REQUESTS";
/// Every variable a manager launch adds; any other launch has them removed.
pub const ENV_KEYS: [&str; 4] = [ENV_SESSION, ENV_TOKEN, ENV_BIN, ENV_REQUESTS];

/// The folder requests and results pass through.
pub fn requests_dir(storage: &Storage) -> PathBuf {
    storage.telemetry().join("requests")
}

// ---------------------------------------------------------------------------
// The protocol.
// ---------------------------------------------------------------------------

/// What a manager asks for.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Command {
    Spawn(Spawn),
    /// Where each helper stands now. `wait` asks this until all are settled.
    Status {
        ids: Vec<String>,
    },
    /// A helper's last answer.
    Output {
        id: String,
    },
    /// The caller's helpers.
    List,
    /// Where the caller itself stands: its part, its task's steps and what
    /// they found. Any session may ask, as for the ones below, unless the
    /// person turned that off ([`crate::peers`]).
    Place,
    /// The other sessions of the caller's project.
    Peers,
    /// Writes to another session of the project, as the caller.
    Message {
        id: String,
        text: String,
        /// Opens a closed session to read it.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        wake: bool,
    },
    /// Adds a task to the caller's project, for the person to start.
    Task {
        title: String,
        #[serde(default)]
        details: String,
    },
    /// Starts a reviewer on the caller's own work.
    Review,
    /// Every session and task of the workspace, or of one project, and where
    /// each stands. Supervisors only, as are the commands below.
    Overview {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        project: Option<String>,
    },
    /// Starts a stopped session again, in its own conversation.
    Resume {
        id: String,
    },
    /// Types a message into a running session and sends it.
    Send {
        id: String,
        text: String,
    },
    /// Starts or stops a project's task queue.
    Queue {
        project: String,
        run: bool,
    },
    /// Marks a task done once its work is in the main branch.
    Done {
        task: String,
    },
    /// Tells the person, on every device paired with this Convoy.
    Notify {
        text: String,
    },
    /// Hands a session over to a fresh one in the same folder, with a brief
    /// of what was done: a long conversation starts again light.
    Handoff {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        agent: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        text: Option<String>,
    },
}

/// A helper to start.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct Spawn {
    pub agent: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    /// A branch for the helper's own worktree.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree: Option<String>,
    /// A worktree on a branch named after the title.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub worktree_auto: bool,
    /// Runs in the agent's own terminal instead of as a chat: some of what
    /// Claude Code can do, such as publishing artifacts, it does only there.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub terminal: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub prompt: String,
    /// Skills to attach, by name, on top of the automatic ones.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skills: Vec<String>,
}

/// One request file.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Request {
    pub version: u32,
    pub id: String,
    /// The calling session, from its `CONVOY_SESSION`.
    pub session: String,
    /// Its secret, from `CONVOY_TOKEN`.
    pub token: String,
    /// When it was written, in milliseconds since the Unix epoch.
    pub at: u64,
    pub command: Command,
}

impl Request {
    pub fn new(session: &str, token: &str, command: Command) -> Self {
        Request {
            version: VERSION,
            id: Uuid::new_v4().to_string(),
            session: session.to_string(),
            token: token.to_string(),
            at: now_ms(),
            command,
        }
    }
}

/// One result file: a value, or the reason there is none.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Response {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default)]
    pub value: Value,
}

impl Response {
    pub fn value(value: impl Serialize) -> Self {
        Response {
            ok: true,
            error: None,
            value: serde_json::to_value(value).unwrap_or(Value::Null),
        }
    }

    pub fn error(message: impl Into<String>) -> Self {
        Response {
            ok: false,
            error: Some(message.into()),
            value: Value::Null,
        }
    }

    pub fn from_result<T: Serialize>(result: Result<T>) -> Self {
        match result {
            Ok(value) => Response::value(value),
            Err(error) => Response::error(error.to_string()),
        }
    }
}

/// Where a helper stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HelperStatus {
    /// Working on its turn, or, in a chat, waiting for an approval.
    Running,
    /// Asks the person something in its terminal, and goes on once answered.
    Waiting,
    /// Its turn ended without an error.
    Done,
    /// Its turn ended with an error, or its process failed.
    Failed,
    /// Stopped before it finished.
    Stopped,
    /// Still running when `wait` gave up. Only `wait` says this.
    Timeout,
}

impl HelperStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            HelperStatus::Running => "running",
            HelperStatus::Waiting => "waiting",
            HelperStatus::Done => "done",
            HelperStatus::Failed => "failed",
            HelperStatus::Stopped => "stopped",
            HelperStatus::Timeout => "timeout",
        }
    }

    /// Whether `wait` stops waiting for it.
    pub fn settled(self) -> bool {
        self != HelperStatus::Running
    }

    /// Whether it is in the middle of a turn, and counts against the limit.
    pub fn busy(self) -> bool {
        matches!(self, HelperStatus::Running | HelperStatus::Waiting)
    }
}

/// A helper as `status`, `list` and `wait` report it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HelperView {
    pub id: String,
    pub status: HelperStatus,
    pub title: String,
    #[serde(default)]
    pub agent: String,
}

/// A session as a supervisor sees it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionView {
    pub id: String,
    pub project_id: String,
    pub project: String,
    pub title: String,
    pub agent: String,
    /// `chat` or `terminal`.
    pub view: String,
    /// Whether its agent's process is alive.
    pub running: bool,
    /// What the sidebar shows: `working`, `waiting` or `done`; none when idle
    /// or when no window has said.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    /// The agent's own conversation id: its transcript's name.
    pub conversation: String,
    /// Where it works.
    pub folder: PathBuf,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<String>,
    /// The manager that started it, for a helper.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
}

/// One stage of a task after its build: QA or the docs.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StageView {
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session: Option<String>,
}

/// A task as a supervisor sees it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TaskView {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub status: String,
    /// The session that builds it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub qa: Option<StageView>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub docs: Option<StageView>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub depends_on: Vec<String>,
    /// The round of fixes it is in; 0 is the first build.
    #[serde(default)]
    pub round: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Why its status did not reach the tracker, when it did not.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tracker_error: Option<String>,
}

/// What `overview` answers.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Overview {
    pub sessions: Vec<SessionView>,
    pub tasks: Vec<TaskView>,
}

// ---------------------------------------------------------------------------
// Files.
// ---------------------------------------------------------------------------

const REQUEST_SUFFIX: &str = ".json";
const RESULT_SUFFIX: &str = ".result.json";
const HEARTBEAT: &str = ".alive";

pub fn request_path(dir: &Path, id: &str) -> PathBuf {
    dir.join(format!("{id}{REQUEST_SUFFIX}"))
}

pub fn result_path(dir: &Path, id: &str) -> PathBuf {
    dir.join(format!("{id}{RESULT_SUFFIX}"))
}

/// The folder, private to this user.
fn ensure_dir(dir: &Path) -> Result<()> {
    fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

/// Written under a name no reader looks at, then renamed into place, so a
/// reader never sees half a file.
pub(crate) fn write_atomic(dir: &Path, name: &Path, body: &[u8]) -> Result<()> {
    ensure_dir(dir)?;
    let temporary = dir.join(format!(".{}.tmp", Uuid::new_v4()));
    let written = (|| -> Result<()> {
        let mut handle = crate::fs::create_private(&temporary)?;
        handle.write_all(body)?;
        drop(handle);
        fs::rename(&temporary, name)?;
        Ok(())
    })();
    if written.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    written
}

/// Ids are UUIDs: nothing from a request reaches a path otherwise.
fn valid_id(id: &str) -> bool {
    crate::patterns::UUID.is_match(id)
}

pub fn write_request(dir: &Path, request: &Request) -> Result<PathBuf> {
    ensure!(valid_id(&request.id), "Invalid request.");
    let path = request_path(dir, &request.id);
    write_atomic(dir, &path, serde_json::to_string(request)?.as_bytes())?;
    Ok(path)
}

pub fn read_request(path: &Path) -> Result<Request> {
    let size = fs::metadata(path)?.len();
    ensure!(size <= MAX_REQUEST, "The request is too large.");
    let request: Request = serde_json::from_str(&fs::read_to_string(path)?)
        .map_err(|_| ConvoyError::message("Malformed request."))?;
    ensure!(
        request.version == VERSION,
        "This request was written by another version of Convoy."
    );
    ensure!(valid_id(&request.id), "Invalid request.");
    Ok(request)
}

pub fn write_result(dir: &Path, id: &str, response: &Response) -> Result<()> {
    ensure!(valid_id(id), "Invalid request.");
    write_atomic(
        dir,
        &result_path(dir, id),
        serde_json::to_string(response)?.as_bytes(),
    )
}

/// The result, once it exists. Taken: the file is removed as it is read.
pub fn take_result(dir: &Path, id: &str) -> Option<Response> {
    let path = result_path(dir, id);
    let text = fs::read_to_string(&path).ok()?;
    let response = serde_json::from_str(&text).ok()?;
    let _ = fs::remove_file(&path);
    Some(response)
}

/// Request files waiting to be handled, oldest first.
pub fn pending(dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut found: Vec<(std::time::SystemTime, PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            let wanted = !name.starts_with('.')
                && name.ends_with(REQUEST_SUFFIX)
                && !name.ends_with(RESULT_SUFFIX);
            if !wanted {
                return None;
            }
            let modified = entry.metadata().and_then(|meta| meta.modified()).ok()?;
            Some((modified, entry.path()))
        })
        .collect();
    found.sort();
    found.into_iter().map(|(_, path)| path).collect()
}

/// Removes requests, results and half-written files nobody came back for.
/// Returns how many went.
pub fn cleanup(dir: &Path, now: std::time::SystemTime) -> usize {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    let mut removed = 0;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name == HEARTBEAT {
            continue;
        }
        let stale = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|modified| now.duration_since(modified).ok())
            .is_some_and(|age| age.as_millis() as u64 > STALE_MS);
        if stale && fs::remove_file(entry.path()).is_ok() {
            removed += 1;
        }
    }
    removed
}

/// Says the app is here to answer.
pub fn heartbeat(dir: &Path) -> Result<()> {
    write_atomic(
        dir,
        &dir.join(HEARTBEAT),
        std::process::id().to_string().as_bytes(),
    )
}

/// Whether the app touched its heartbeat recently.
pub fn alive(dir: &Path, now: std::time::SystemTime) -> bool {
    fs::metadata(dir.join(HEARTBEAT))
        .and_then(|meta| meta.modified())
        .ok()
        .is_some_and(|modified| match now.duration_since(modified) {
            Ok(age) => (age.as_millis() as u64) < ALIVE_MS,
            // Written a moment "after" now: a clock step, still alive.
            Err(_) => true,
        })
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// Secrets.
// ---------------------------------------------------------------------------

/// A fresh secret: 244 random bits from the system's generator.
pub fn new_token() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

/// Compares in time that does not depend on where they differ.
pub fn tokens_match(expected: &str, given: &str) -> bool {
    let (a, b) = (expected.as_bytes(), given.as_bytes());
    if a.is_empty() || a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// The secret each running manager was launched with. In memory only.
#[derive(Debug, Default)]
pub struct Tokens {
    by_session: HashMap<String, String>,
}

impl Tokens {
    /// A new secret for a manager launch, replacing any earlier one.
    pub fn issue(&mut self, session: &str) -> String {
        let token = new_token();
        self.by_session.insert(session.to_string(), token.clone());
        token
    }

    pub fn revoke(&mut self, session: &str) {
        self.by_session.remove(session);
    }

    pub fn check(&self, session: &str, token: &str) -> bool {
        self.by_session
            .get(session)
            .is_some_and(|expected| tokens_match(expected, token))
    }
}

/// The caller, once its secret and its standing are checked. Only a session
/// launched by this app, holding the secret it was given, gets through, and
/// only one that is a manager or is connected to the others. What it may ask
/// for is checked with each command.
pub fn authorize<'a>(
    workspace: &'a Workspace,
    tokens: &Tokens,
    request: &Request,
) -> Result<&'a Session> {
    ensure!(
        tokens.check(&request.session, &request.token),
        "Convoy does not know this session. Start it from Convoy."
    );
    let session = workspace.session(&request.session)?;
    ensure!(
        (session.is_manager() && session.parent_id.is_none())
            || crate::peers::connected(workspace, session),
        "Sessions are not connected in Convoy's settings."
    );
    ensure!(!session.is_archived(), "This session is archived.");
    Ok(session)
}

// ---------------------------------------------------------------------------
// Starting a helper.
// ---------------------------------------------------------------------------

/// A helper about to be created.
#[derive(Debug, Clone, PartialEq)]
pub struct HelperPlan {
    pub parent: String,
    pub session: NewSession,
    /// A branch for its own worktree, when asked for one.
    pub branch: Option<String>,
    /// Whether it runs in a terminal rather than as a chat.
    pub terminal: bool,
}

/// A manager's helpers, in the order they were started.
pub fn children<'a>(workspace: &'a Workspace, parent: &str) -> Vec<&'a Session> {
    workspace
        .state()
        .sessions
        .iter()
        .filter(|session| session.parent_id.as_deref() == Some(parent))
        .collect()
}

/// A title from the first line of a prompt.
pub fn title_from(prompt: &str) -> String {
    let line = prompt
        .lines()
        .map(|line| line.trim().trim_start_matches(['#', '*', '>', '-', ' ']))
        .find(|line| !line.is_empty())
        .unwrap_or("Helper");
    let mut title: String = line.chars().take(60).collect();
    if line.chars().count() > 60 {
        title = format!("{}…", title.chars().take(57).collect::<String>().trim_end());
    }
    title
}

/// A branch name from a title, under the project's prefix, else the one in
/// Settings, as the New session sheet suggests it. The id's start keeps two
/// helpers with one title apart.
pub fn branch_for(workspace: &Workspace, project_id: &str, title: &str) -> String {
    let prefix = workspace
        .project(project_id)
        .ok()
        .and_then(|project| project.branch_prefix.clone())
        .filter(|prefix| !prefix.is_empty())
        .unwrap_or_else(|| workspace.settings().branch_prefix.clone());
    let prefix = if prefix.is_empty() {
        "convoy".to_string()
    } else {
        prefix
    };
    let mut slug = String::new();
    for c in title.to_lowercase().chars() {
        if c.is_ascii_alphanumeric() {
            slug.push(c);
        } else if !slug.ends_with('-') && !slug.is_empty() {
            slug.push('-');
        }
    }
    let slug: String = slug.trim_matches('-').chars().take(40).collect();
    let slug = slug.trim_end_matches('-');
    let suffix = &Uuid::new_v4().simple().to_string()[..6];
    if slug.is_empty() {
        format!("{prefix}/helper-{suffix}")
    } else {
        format!("{prefix}/{slug}-{suffix}")
    }
}

/// A branch name Git takes and nothing can mistake for an option.
pub fn valid_branch(branch: &str) -> bool {
    !branch.is_empty()
        && branch.len() <= 200
        && !branch.starts_with(['-', '/'])
        && !branch.ends_with(['/', '.'])
        && !branch.contains("..")
        && !branch.contains("//")
        && !branch.ends_with(".lock")
        && branch
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "._/-".contains(c))
}

/// Checks a spawn and works out the helper. `running` is how many of the
/// caller's helpers are running now.
pub fn plan_spawn(
    workspace: &Workspace,
    caller: &Session,
    spawn: &Spawn,
    running: usize,
) -> Result<HelperPlan> {
    ensure!(
        crate::peers::may_delegate(workspace, caller),
        "This session cannot start helpers: it is one itself, or it only checks another's work."
    );
    ensure!(
        running < MAX_RUNNING,
        "{MAX_RUNNING} helpers are already running. Wait for one to finish first."
    );
    let (agent, acp_agent, provider_profile) =
        crate::provider::api::resolve_key(&workspace.state().profiles, spawn.agent.trim())
            .map_err(|_| ConvoyError::message("Unknown agent. Use claude, codex or acp:<id>."))?;
    if spawn.terminal {
        // Without its hooks nothing says when a terminal's turn is over, and
        // whoever waits for the helper would wait for ever.
        ensure!(
            agent == Agent::Claude,
            "Only a claude helper can run in a terminal."
        );
        ensure!(
            workspace.settings().status_hooks,
            "A terminal helper needs Claude Code's status hooks. They are turned off in Convoy's settings."
        );
    }
    let prompt = spawn.prompt.trim();
    ensure!(!prompt.is_empty(), "Give the helper a prompt.");
    ensure!(
        utf16_len(prompt) <= 32_000,
        "The prompt is too long (32,000 characters at most)."
    );
    let model = spawn.model.clone().unwrap_or_default();
    ensure!(
        utf16_len(&model) <= 100 && MODEL.is_match(&model),
        "Invalid model name."
    );
    let effort = spawn.effort.clone().unwrap_or_default();
    ensure!(
        effort.is_empty() || crate::provider::valid_effort(agent, &effort),
        "Invalid effort."
    );
    let title = match spawn.title.as_deref().map(str::trim) {
        Some(title) if !title.is_empty() => title.to_string(),
        _ => title_from(prompt),
    };
    ensure!(utf16_len(&title) <= 200, "The title is too long.");
    let branch = match spawn.worktree.as_deref().map(str::trim) {
        Some(branch) if !branch.is_empty() => {
            ensure!(valid_branch(branch), "Invalid branch name.");
            Some(branch.to_string())
        }
        _ if spawn.worktree_auto => Some(branch_for(workspace, &caller.project_id, &title)),
        _ => None,
    };
    let mut session = NewSession::new(caller.project_id.clone(), agent, title);
    session.acp_agent = acp_agent;
    session.prompt = prompt.to_string();
    session.model = model;
    session.effort = effort;
    // The manager's own account when it is the same agent; otherwise the
    // system login, as a new session gets.
    session.profile_id = provider_profile.or_else(|| {
        caller
            .profile_id
            .clone()
            .filter(|_| caller.agent == agent && agent.is_native())
            // A provider's account is asked for by its own name.
            .filter(|id| {
                !workspace
                    .state()
                    .profiles
                    .iter()
                    .any(|profile| &profile.id == id && profile.provider.is_some())
            })
    });
    Ok(HelperPlan {
        parent: caller.id.clone(),
        session,
        branch,
        terminal: spawn.terminal,
    })
}

/// Creates the helper's session: under its manager, shown as it runs. Returns
/// its id. The worktree and the start are the caller's.
pub fn create_helper(workspace: &mut Workspace, plan: &HelperPlan) -> Result<String> {
    let before: Vec<String> = workspace
        .state()
        .sessions
        .iter()
        .map(|session| session.id.clone())
        .collect();
    workspace.add_session(plan.session.clone())?;
    let id = workspace
        .state()
        .sessions
        .iter()
        .rev()
        .find(|session| !before.contains(&session.id))
        .map(|session| session.id.clone())
        .ok_or_else(|| ConvoyError::message("Session not found."))?;
    let parent = plan.parent.clone();
    let child = id.clone();
    let view = if plan.terminal { "terminal" } else { "chat" };
    workspace.update(move |state| {
        let session = state
            .sessions
            .iter_mut()
            .find(|session| session.id == child)
            .ok_or_else(|| ConvoyError::message("Session not found."))?;
        session.parent_id = Some(parent);
        session.view = Some(view.into());
        Ok(())
    })?;
    Ok(id)
}

/// Checks that every id is one of the caller's helpers.
pub fn own_helpers(workspace: &Workspace, caller: &str, ids: &[String]) -> Result<()> {
    ensure!(!ids.is_empty(), "Name at least one helper.");
    ensure!(ids.len() <= 64, "Too many helpers at once.");
    for id in ids {
        let mine = workspace
            .session(id)
            .is_ok_and(|session| session.parent_id.as_deref() == Some(caller));
        ensure!(mine, "{id} is not one of this session's helpers.");
    }
    Ok(())
}

/// The last thing the agent said, from a conversation's events.
pub fn last_answer(events: &[ChatEvent]) -> Option<String> {
    events.iter().rev().find_map(|event| match event {
        ChatEvent::TextDone { text, .. } if !text.trim().is_empty() => Some(text.clone()),
        _ => None,
    })
}

// ---------------------------------------------------------------------------
// Supervising.
// ---------------------------------------------------------------------------

/// Only a supervisor follows sessions that are not its own helpers.
pub fn supervising(caller: &Session) -> Result<()> {
    ensure!(
        caller.is_supervisor(),
        "This session is not a supervisor. Mark it as one in Convoy."
    );
    Ok(())
}

/// A session a supervisor may act on: any other one that is not archived.
pub fn target<'a>(workspace: &'a Workspace, caller: &Session, id: &str) -> Result<&'a Session> {
    ensure!(id != caller.id, "A supervisor cannot act on itself.");
    let session = workspace.session(id)?;
    ensure!(!session.is_archived(), "This session is archived.");
    Ok(session)
}

/// A supervisor marks a task done once its work is merged: only one that
/// has finished building, never one that is queued, building or planned.
pub fn finish_task(workspace: &mut Workspace, caller: &Session, id: &str) -> Result<()> {
    supervising(caller)?;
    let status = workspace
        .state()
        .tasks
        .iter()
        .find(|task| task.id == id)
        .map(|task| task.status);
    ensure!(status.is_some(), "No such task.");
    ensure!(
        matches!(
            status,
            Some(TaskStatus::Review | TaskStatus::Pr | TaskStatus::Testing | TaskStatus::Attention)
        ),
        "Only a task that finished building can be marked done."
    );
    workspace.set_task_status(id, TaskStatus::Done)?;
    Ok(())
}

/// What a supervisor may type into a session.
pub fn message(text: &str) -> Result<&str> {
    let text = text.trim();
    ensure!(!text.is_empty(), "Write a message.");
    ensure!(
        utf16_len(text) <= 32_000,
        "The message is too long (32,000 characters at most)."
    );
    Ok(text)
}

/// The word a status serializes to.
fn word(value: &impl Serialize) -> String {
    serde_json::to_value(value)
        .ok()
        .and_then(|value| value.as_str().map(str::to_string))
        .unwrap_or_default()
}

/// Every session but the caller's own and the archived ones, and every task,
/// of the workspace or of the project named by id or title. `running` says
/// whether a session's process is alive; `states` is what the window shows.
pub fn overview(
    workspace: &Workspace,
    caller: &Session,
    project: Option<&str>,
    running: &dyn Fn(&str) -> bool,
    states: &HashMap<String, String>,
) -> Result<Overview> {
    let state = workspace.state();
    let wanted = match project.map(str::trim).filter(|project| !project.is_empty()) {
        Some(name) => {
            let found = state
                .projects
                .iter()
                .find(|project| project.id == name || project.title == name);
            let Some(found) = found else {
                return Err(ConvoyError::message(format!("No project {name}.")));
            };
            Some(found.id.clone())
        }
        None => None,
    };
    let in_scope = |project_id: &str| wanted.as_deref().is_none_or(|id| id == project_id);
    let titles: HashMap<&str, &str> = state
        .projects
        .iter()
        .map(|project| (project.id.as_str(), project.title.as_str()))
        .collect();
    let folders: HashMap<&str, &Path> = state
        .projects
        .iter()
        .map(|project| (project.id.as_str(), project.path.as_path()))
        .collect();
    let sessions = state
        .sessions
        .iter()
        .filter(|session| {
            session.id != caller.id && !session.is_archived() && in_scope(&session.project_id)
        })
        .map(|session| SessionView {
            id: session.id.clone(),
            project_id: session.project_id.clone(),
            project: titles
                .get(session.project_id.as_str())
                .map(|title| title.to_string())
                .unwrap_or_default(),
            title: session.title.clone(),
            agent: session.agent.as_str().to_string(),
            view: session.shown_as(workspace.settings()).to_string(),
            running: running(&session.id),
            state: states.get(&session.id).cloned(),
            conversation: session.provider_id.clone(),
            folder: session.working_directory.clone().unwrap_or_else(|| {
                folders
                    .get(session.project_id.as_str())
                    .map(|path| path.to_path_buf())
                    .unwrap_or_default()
            }),
            task: session.task_id.clone(),
            parent: session.parent_id.clone(),
        })
        .collect();
    let tasks = state
        .tasks
        .iter()
        .filter(|task| in_scope(&task.project_id))
        .map(|task| TaskView {
            id: task.id.clone(),
            project_id: task.project_id.clone(),
            title: task.title.clone(),
            status: word(&task.status),
            session: task.session_id.clone(),
            qa: task.qa.as_ref().map(|qa| StageView {
                status: word(&qa.status),
                session: qa.session_id.clone(),
            }),
            docs: task.docs_run.as_ref().map(|docs| StageView {
                status: word(&docs.status),
                session: docs.session_id.clone(),
            }),
            depends_on: task.depends_on.clone(),
            round: task.round,
            error: task.last_error.clone(),
            tracker_error: task
                .sync
                .as_ref()
                .and_then(|sync| sync.last.as_ref())
                .filter(|last| !last.ok)
                .map(|last| last.message.clone()),
        })
        .collect();
    Ok(Overview { sessions, tasks })
}

// ---------------------------------------------------------------------------
// Following helpers.
// ---------------------------------------------------------------------------

/// How a helper's process ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Exit {
    Code(i32),
    Stopped,
}

/// What is known of one helper since this app started it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Tracked {
    pub parent: String,
    pub in_turn: bool,
    /// Asks the person something in its terminal.
    pub waiting: bool,
    pub turns: u32,
    pub error: Option<String>,
    pub exit: Option<Exit>,
    /// The last complete assistant message seen live.
    pub last_text: Option<String>,
}

/// A change worth recording in the manager's activity.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Settled {
    pub parent: String,
    pub child: String,
    pub status: HelperStatus,
}

/// Every helper this app has started, followed through its chat events.
#[derive(Debug, Default)]
pub struct Tracker {
    children: HashMap<String, Tracked>,
}

impl Tracker {
    /// Starts following a helper. It is in its first turn from the start:
    /// the prompt is on its way, and `wait` must not see it idle before then.
    pub fn track(&mut self, child: &str, parent: &str) {
        self.children.insert(
            child.to_string(),
            Tracked {
                parent: parent.to_string(),
                in_turn: true,
                ..Default::default()
            },
        );
    }

    pub fn get(&self, child: &str) -> Option<&Tracked> {
        self.children.get(child)
    }

    /// One chat event of any session; only helpers' matter. Returns the
    /// helper's new standing when a turn just ended.
    pub fn observe(&mut self, child: &str, event: &ChatEvent) -> Option<Settled> {
        let tracked = self.children.get_mut(child)?;
        match event {
            ChatEvent::TurnStarted => {
                tracked.in_turn = true;
                tracked.waiting = false;
                tracked.error = None;
                None
            }
            ChatEvent::TextDone { text, .. } if !text.trim().is_empty() => {
                tracked.last_text = Some(text.clone());
                None
            }
            ChatEvent::TurnEnded { error, .. } => {
                let was = tracked.in_turn;
                tracked.in_turn = false;
                tracked.waiting = false;
                tracked.turns += 1;
                tracked.error = error.clone();
                was.then(|| Settled {
                    parent: tracked.parent.clone(),
                    child: child.to_string(),
                    status: if error.is_some() {
                        HelperStatus::Failed
                    } else {
                        HelperStatus::Done
                    },
                })
            }
            _ => None,
        }
    }

    /// What a terminal helper's own hooks say of it: no chat events come from
    /// a terminal. Returns what [`Tracker::observe`] would.
    pub fn reported(&mut self, child: &str, state: AgentState) -> Option<Settled> {
        match state {
            AgentState::Working => self.observe(child, &ChatEvent::TurnStarted),
            AgentState::Done => self.observe(
                child,
                &ChatEvent::TurnEnded {
                    usage: Default::default(),
                    error: None,
                },
            ),
            AgentState::Waiting => {
                let tracked = self.children.get_mut(child)?;
                tracked.in_turn = true;
                tracked.waiting = true;
                None
            }
            // Before its first turn, and as it closes: neither ends a turn.
            AgentState::Idle | AgentState::Ended => None,
        }
    }

    /// The helper's process ended. Returns its standing when that is news:
    /// a process that ends mid-turn ends the turn with it.
    pub fn ended(&mut self, child: &str, exit: Exit) -> Option<Settled> {
        let tracked = self.children.get_mut(child)?;
        let was = tracked.in_turn;
        tracked.exit = Some(exit);
        tracked.in_turn = false;
        tracked.waiting = false;
        // Ended mid-turn: the turn ends with the process, as the exit says.
        if was {
            match exit {
                Exit::Code(0) => tracked.turns += 1,
                Exit::Code(code) => {
                    tracked.turns += 1;
                    tracked.error = Some(format!("The agent exited with code {code}."));
                }
                Exit::Stopped => tracked.turns = 0,
            }
        }
        let parent = tracked.parent.clone();
        let status = self.status(child, false);
        was.then(|| Settled {
            parent,
            child: child.to_string(),
            status,
        })
    }

    /// Where the helper stands. `running` is whether its process is alive;
    /// it decides for a helper this app did not start.
    pub fn status(&self, child: &str, running: bool) -> HelperStatus {
        let Some(tracked) = self.children.get(child) else {
            return if running {
                HelperStatus::Running
            } else {
                HelperStatus::Stopped
            };
        };
        status_of(tracked)
    }
}

/// The rules `wait` follows. A finished turn is done whatever happened to the
/// process afterwards; otherwise the exit decides.
pub fn status_of(tracked: &Tracked) -> HelperStatus {
    if tracked.in_turn {
        return if tracked.waiting {
            HelperStatus::Waiting
        } else {
            HelperStatus::Running
        };
    }
    if tracked.turns > 0 {
        return if tracked.error.is_some() {
            HelperStatus::Failed
        } else {
            HelperStatus::Done
        };
    }
    match tracked.exit {
        Some(Exit::Code(0)) => HelperStatus::Done,
        Some(Exit::Code(_)) => HelperStatus::Failed,
        Some(Exit::Stopped) => HelperStatus::Stopped,
        // Idle before any turn: it never got its prompt.
        None => HelperStatus::Stopped,
    }
}

// ---------------------------------------------------------------------------
// The manager's launch.
// ---------------------------------------------------------------------------

/// What an agent is launched with, on top of the usual, to reach Convoy: a
/// manager's, and any session's that is connected to the others.
#[derive(Debug, Clone, PartialEq)]
pub struct ManagerLaunch {
    pub token: String,
    /// The Convoy binary the agent runs.
    pub bin: PathBuf,
    pub requests: PathBuf,
}

impl ManagerLaunch {
    pub fn env(&self, session: &str) -> Vec<(String, String)> {
        vec![
            (ENV_SESSION.into(), session.to_string()),
            (ENV_TOKEN.into(), self.token.clone()),
            (ENV_BIN.into(), self.bin.to_string_lossy().into_owned()),
            (
                ENV_REQUESTS.into(),
                self.requests.to_string_lossy().into_owned(),
            ),
        ]
    }
}

/// What a manager is told about its helpers. Short: it reads this on every
/// turn.
pub fn instructions(platform: crate::Platform) -> String {
    let bin = if platform.is_windows() {
        "& $env:CONVOY_BIN"
    } else {
        "\"$CONVOY_BIN\""
    };
    format!(
        "You are a manager session in Convoy. You can hand work to helper sessions: other coding agents working in this same project, each with its own conversation. Run these from your shell:\n\
         - {bin} --session spawn --agent codex|claude --prompt \"<task>\" [--title <t>] [--model <m>] [--effort <e>] [--worktree-auto | --worktree <branch>] [--skill <name>] [--terminal]  → prints the helper's id. --prompt @file reads the prompt from a file. --worktree-auto gives the helper its own git worktree and branch, so parallel helpers never edit the same files. --skill attaches a skill from Convoy's library by name. --terminal runs a claude helper in its own terminal.\n\
         - {bin} --session wait <id> [<id>…] [--timeout 90]  → blocks until each helper finishes its turn; prints one JSON line per helper with status done, failed, stopped, waiting or timeout. On timeout, run it again. waiting: it asks the person something in its terminal; tell them.\n\
         - {bin} --session output <id>  → prints the helper's final answer.\n\
         - {bin} --session list  → your helpers and their status.\n\
         At most {MAX_RUNNING} helpers run at once. Give each one a complete, self-contained task: it sees nothing of this conversation. Spawn, then wait, then read the output, then check the work yourself. Example:\n\
         id=$({bin} --session spawn --agent codex --title \"Add parser tests\" --prompt \"Add unit tests for parse() in src/parse.rs and run them.\")\n\
         {bin} --session wait \"$id\" && {bin} --session output \"$id\""
    )
}

/// What a supervisor is told on top of a manager's instructions.
pub fn supervisor_instructions(platform: crate::Platform) -> String {
    let bin = if platform.is_windows() {
        "& $env:CONVOY_BIN"
    } else {
        "\"$CONVOY_BIN\""
    };
    format!(
        "You are also a supervisor: you follow every other session and task in this Convoy, not only your helpers.\n\
         - {bin} --session overview [--project <id or title>]  → JSON: every session (running, state working|waiting|done, conversation id, folder, task) and every task (status, its build session, qa and docs stages with their sessions, errors).\n\
         - {bin} --session output <id>  → any session's last answer.\n\
         - {bin} --session resume <id>  → starts a stopped session again in its own conversation. It does not continue by itself: send it a message next.\n\
         - {bin} --session send <id> --text \"<message>\"  → types the message into a running session and sends it. --text @file reads it from a file.\n\
         - {bin} --session queue start|stop <project id>  → starts or stops that project's task queue.\n\
         - {bin} --session done <task id>  → marks a task done once its work is merged; the tasks waiting for it can start.\n\
         - {bin} --session handoff <id> [--agent claude|codex] [--model <m>] [--text \"<words for the new agent>\"]  → stops the session and starts a fresh one in the same folder, branch and task, briefed with what was asked, the conversation and what is not committed; prints the new id. Use it when a conversation has grown long.\n\
         - {bin} --session notify --text \"<message>\"  → tells the person on their phone and other devices. Your own finished turns do not notify them; this does.\n\
         A session's transcript is the agent's own file named after its conversation id; read it when the last answer is not enough."
    )
}

/// The flags that hand a manager its instructions in a terminal launch:
/// Claude's appended system prompt, Codex's `developer_instructions`
/// setting (a TOML string; JSON's escaping is valid TOML).
pub fn terminal_flags(agent: Agent, instructions: &str) -> Vec<String> {
    match agent {
        Agent::Claude => vec!["--append-system-prompt".into(), instructions.into()],
        Agent::Codex => vec![
            "-c".into(),
            format!(
                "developer_instructions={}",
                serde_json::to_string(instructions).unwrap_or_default()
            ),
        ],
        // An ACP agent gets them ahead of its first turn instead.
        Agent::Acp => Vec::new(),
    }
}

#[cfg(test)]
mod tests;
