//! What the front end may ask for.
//!
//! Every command is a thin call into `convoy-core`. Nothing is decided here:
//! the web view shows state and passes input back, and the rules it obeys are
//! the same ones the GTK and Electron builds obey, from the same crate.

pub mod agents;
pub mod clipboard;
pub mod docs;
pub mod files;
pub mod handoff;
pub mod icons;
pub mod images;
pub mod integrations;
pub mod limits;
pub mod macos;
pub mod planning;
pub mod project;
pub mod session;
pub mod sweep;
pub mod turns;
pub mod usage;

use convoy_core::model::Session;
use convoy_core::{Storage, Workspace as CoreWorkspace};
use serde::Serialize;
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{Emitter, Runtime, State};

use crate::pty::Terminals;

/// The workspace, opened once and kept. A damaged or future file is reported
/// rather than replaced, so the user is told which file to look at.
pub struct Workspace {
    pub storage: Storage,
    inner: Mutex<Option<CoreWorkspace>>,
    /// The workspace file as the last call left it, and what each project's
    /// tasks looked like then, as a digest.
    seen: Mutex<Seen>,
    /// Told which projects' tasks changed, once the call that changed them is over.
    on_tasks: OnceLock<Box<dyn Fn(Vec<String>) + Send + Sync>>,
}

/// A cheap way to tell that the workspace was written since the last look:
/// every write is a new file renamed into place, so its inode, time or size
/// differ. Reading changes none of them, and costs one `stat`.
#[derive(Clone, Copy, PartialEq, Default)]
struct Stamp {
    modified: Option<std::time::SystemTime>,
    len: u64,
    inode: u64,
}

impl Stamp {
    fn of(file: &Path) -> Stamp {
        let Ok(meta) = std::fs::metadata(file) else {
            return Stamp::default();
        };
        #[cfg(unix)]
        let inode = std::os::unix::fs::MetadataExt::ino(&meta);
        #[cfg(not(unix))]
        let inode = 0;
        Stamp {
            modified: meta.modified().ok(),
            len: meta.len(),
            inode,
        }
    }
}

#[derive(Default)]
struct Seen {
    stamp: Stamp,
    digests: HashMap<String, u64>,
}

/// One digest per project of its tasks, in order. A change to any field of
/// any task changes it.
fn task_digests(tasks: &[convoy_core::model::Task]) -> HashMap<String, u64> {
    let mut hashers: HashMap<String, std::collections::hash_map::DefaultHasher> = HashMap::new();
    for task in tasks {
        let hasher = hashers.entry(task.project_id.clone()).or_default();
        serde_json::to_vec(task).unwrap_or_default().hash(hasher);
    }
    hashers
        .into_iter()
        .map(|(project, hasher)| (project, hasher.finish()))
        .collect()
}

impl Workspace {
    pub fn new() -> Self {
        Workspace::at(Storage::default())
    }

    /// The same thing pointed somewhere else, which is how a test gets one
    /// without writing into the workspace the user is actually using.
    pub fn at(storage: Storage) -> Self {
        Workspace {
            storage,
            inner: Mutex::new(None),
            seen: Mutex::new(Seen::default()),
            on_tasks: OnceLock::new(),
        }
    }

    /// Every change to a task, from whichever window, device, queue or
    /// pipeline step made it, is announced as `tasks:changed {projectIds}`
    /// (docs/remote.md). All of them pass through [`Workspace::with`], so the
    /// tasks are compared there rather than in each command.
    pub fn announce_tasks<R: Runtime>(&self, app: tauri::AppHandle<R>) {
        let _ = self.on_tasks.set(Box::new(move |project_ids| {
            let _ = app.emit(
                "tasks:changed",
                serde_json::json!({ "projectIds": project_ids }),
            );
        }));
    }

    pub fn with<T>(
        &self,
        action: impl FnOnce(&mut CoreWorkspace) -> Result<T, String>,
    ) -> Result<T, String> {
        let (result, changed) = {
            let mut guard = self.inner.lock().map_err(|_| "Workspace unavailable.")?;
            if guard.is_none() {
                let loaded = CoreWorkspace::load(self.storage.workspace_file())
                    .map_err(|error| error.to_string())?;
                // What was loaded is the baseline, not a change.
                *self.seen.lock().map_err(|_| "Workspace unavailable.")? = Seen {
                    stamp: Stamp::of(&self.storage.workspace_file()),
                    digests: task_digests(&loaded.state().tasks),
                };
                *guard = Some(loaded);
            }
            let workspace = guard.as_mut().expect("just loaded");
            let result = action(workspace);
            (result, self.changed_tasks(workspace))
        };
        if !changed.is_empty() {
            if let Some(announce) = self.on_tasks.get() {
                announce(changed);
            }
        }
        result
    }

    /// The projects whose tasks differ from after the previous call. Nothing is
    /// hashed unless the file was written, which reads never do, and nothing at
    /// all when no one is told.
    fn changed_tasks(&self, workspace: &CoreWorkspace) -> Vec<String> {
        if self.on_tasks.get().is_none() {
            return Vec::new();
        }
        let stamp = Stamp::of(&self.storage.workspace_file());
        let Ok(mut seen) = self.seen.lock() else {
            return Vec::new();
        };
        if seen.stamp == stamp && stamp != Stamp::default() {
            return Vec::new();
        }
        let now = task_digests(&workspace.state().tasks);
        let before = std::mem::replace(
            &mut *seen,
            Seen {
                stamp,
                digests: now.clone(),
            },
        )
        .digests;
        now.iter()
            .filter(|(project, digest)| before.get(*project) != Some(digest))
            .map(|(project, _)| project.clone())
            .chain(
                before
                    .keys()
                    .filter(|project| !now.contains_key(*project))
                    .cloned(),
            )
            .collect()
    }

    /// Runs a core call that returns `Result`, turning its message into the
    /// one the user sees. The wording is already reviewed; it is not rephrased.
    pub fn act<T>(
        &self,
        action: impl FnOnce(&mut CoreWorkspace) -> convoy_core::Result<T>,
    ) -> Result<T, String> {
        self.with(|workspace| action(workspace).map_err(|error| error.to_string()))
    }
}

impl Default for Workspace {
    fn default() -> Self {
        Workspace::new()
    }
}

/// One git mutation per repository at a time.
///
/// Tauri runs commands concurrently, so two clicks a moment apart can reach
/// `git` together. Two writers in one checkout is how an index lock is hit, or
/// worse, how a stage and a discard interleave. Reads are left alone: they are
/// short, and `git` handles concurrent readers itself.
#[derive(Default)]
pub struct Repositories {
    inner: Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>,
}

impl Repositories {
    /// Runs `action` with this repository to itself. Per directory rather than
    /// one lock for everything, because a push can take seconds and another
    /// project has no reason to wait for it.
    pub fn with<T>(&self, directory: &Path, action: impl FnOnce() -> T) -> T {
        let lock = {
            let Ok(mut repositories) = self.inner.lock() else {
                return action();
            };
            Arc::clone(
                repositories
                    .entry(directory.to_path_buf())
                    .or_insert_with(|| Arc::new(Mutex::new(()))),
            )
        };
        let _held = lock.lock();
        action()
    }
}

/// The folder a session works in, or a project's own checkout when the id
/// names a project rather than a session.
pub fn directory_or_project(workspace: &Workspace, id: &str) -> Result<std::path::PathBuf, String> {
    workspace.act(|core| {
        if core.session(id).is_ok() {
            return convoy_core::session::directory_for(core, id);
        }
        Ok(core.project(id)?.path.clone())
    })
}

#[derive(Serialize)]
pub struct ProjectView {
    pub id: String,
    pub title: String,
    pub path: String,
    pub group: Option<String>,
    /// The group row this project sits under, as on macOS.
    pub parent_id: Option<String>,
    pub is_group: bool,
    pub icon: Option<String>,
    pub color: Option<String>,
    /// What new sessions and tasks here start with, when the project says.
    pub default_agent: Option<String>,
    pub branch_prefix: Option<String>,
    pub task_mode: Option<String>,
    pub auto_run_tasks: bool,
    /// Test commands or a QA agent are set up, so a task moved to testing is tested.
    pub qa: bool,
    /// Finished tasks here are tested by themselves.
    pub qa_auto: bool,
    /// New tasks here are reviewed automatically.
    pub review_auto: bool,
    /// Who reviews here, when the project names an agent.
    pub review_agent: Option<String>,
    /// New tasks here are planned first.
    pub plan_first_default: bool,
    /// A document is written for each task once QA passes.
    pub docs_auto: bool,
    pub sessions: usize,
    pub running: usize,
}

#[derive(Serialize)]
pub struct SessionView {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub agent: String,
    pub provider_id: String,
    pub model: String,
    /// The effort level chosen; empty is the agent's default.
    pub effort: String,
    /// What it may do without asking; empty follows the settings.
    pub permission_mode: String,
    /// The account it signs in with; none is the system login.
    pub profile_id: Option<String>,
    pub notes: String,
    pub started: bool,
    pub running: bool,
    pub archived: bool,
    pub pinned: bool,
    pub branch: Option<String>,
    pub working_directory: Option<String>,
    pub owns_worktree: bool,
    pub worktree_removed: bool,
    pub review_of: Option<String>,
    /// The task this session tests, for a QA run.
    pub qa_of: Option<String>,
    pub task_id: Option<String>,
    /// `chat` or `terminal`: the session's choice, or the settings default.
    pub view: String,
    /// The manager that started it, for a helper.
    pub parent_id: Option<String>,
    /// Whether it can start helpers.
    pub manager: bool,
    /// Whether it follows every other session; its own finished turns do
    /// not notify anyone.
    pub supervisor: bool,
    /// Skills it starts with, by id.
    pub skills: Vec<String>,
    /// When Convoy made it (ISO 8601); none for older sessions.
    pub created_at: Option<String>,
}

#[derive(Serialize)]
pub struct WorkspaceView {
    pub projects: Vec<ProjectView>,
    /// Every project's sessions that are not archived, for the sidebar, the
    /// pinned list and the palette, which all span projects.
    pub sessions: Vec<SessionView>,
    pub running: Vec<String>,
    pub storage: String,
}

/// A session's name as the window shows it. One started without a message
/// is named after its agent and the time, which tells nothing apart; once
/// its conversation has a name — the one `claude --resume` shows, or its
/// first message — that is shown instead.
fn shown_title(session: &Session, state: &convoy_core::model::State, accounts: &Path) -> String {
    use convoy_core::provider::transcripts;
    if session.provider_id.is_empty()
        || !transcripts::is_placeholder_title(session.agent, &session.title)
    {
        return session.title.clone();
    }
    let Ok(account) = convoy_core::accounts::account_environment(
        session,
        &state.profiles,
        accounts,
        &convoy_core::provider::launch::current_environment(),
    ) else {
        return session.title.clone();
    };
    let directory = session.working_directory.clone().or_else(|| {
        state
            .projects
            .iter()
            .find(|project| project.id == session.project_id)
            .map(|project| project.path.clone())
    });
    directory
        .and_then(|directory| {
            transcripts::conversation_name(
                session.agent,
                &account.home,
                &directory,
                &session.provider_id,
            )
        })
        .unwrap_or_else(|| session.title.clone())
}

pub fn view_of(
    session: &Session,
    running: bool,
    in_chat: bool,
    state: &convoy_core::model::State,
    accounts: &Path,
) -> SessionView {
    let settings = &state.settings;
    SessionView {
        id: session.id.clone(),
        project_id: session.project_id.clone(),
        title: shown_title(session, state, accounts),
        agent: convoy_core::provider::acp_agents::key(session.agent, session.acp_agent.as_deref()),
        provider_id: session.provider_id.clone(),
        model: session.model.clone().unwrap_or_default(),
        effort: session.effort.clone().unwrap_or_default(),
        permission_mode: session.permission_mode.clone().unwrap_or_default(),
        profile_id: session.profile_id.clone(),
        notes: session.notes.clone().unwrap_or_default(),
        started: session.started,
        running,
        archived: session.is_archived(),
        pinned: session.is_pinned(),
        branch: session.branch.clone(),
        working_directory: session
            .working_directory
            .as_ref()
            .map(|path| path.to_string_lossy().into_owned()),
        owns_worktree: session.owns_worktree(),
        worktree_removed: session.worktree_removed(),
        review_of: session.review_of.clone(),
        qa_of: session.qa_of.clone(),
        task_id: session.task_id.clone(),
        // What runs in the chat is shown there even with the chat turned off,
        // such as a manager's helper: a terminal would have nothing to show.
        view: if in_chat {
            "chat".into()
        } else {
            session.shown_as(settings).to_string()
        },
        parent_id: session.parent_id.clone(),
        manager: session.is_manager(),
        supervisor: session.is_supervisor(),
        skills: session.skill_ids().to_vec(),
        created_at: session.created_at.clone(),
    }
}

#[tauri::command]
pub fn workspace_read(
    workspace: State<'_, Workspace>,
    terminals: State<'_, Arc<Terminals>>,
    chats: State<'_, Arc<crate::chat::Chats>>,
) -> Result<WorkspaceView, String> {
    // Login terminals and shells are not sessions.
    let running: Vec<String> = crate::chat::running_ids(&terminals, &chats)
        .into_iter()
        .filter(|id| !crate::pty::beside(id))
        .collect();
    let storage = workspace.storage.root().to_string_lossy().into_owned();
    let accounts = workspace.storage.accounts();
    workspace.with(|workspace| {
        let state = workspace.state();
        let projects = state
            .projects
            .iter()
            .map(|project| {
                let project = &convoy_core::project_file::effective(project);
                let own: Vec<&Session> = state
                    .sessions
                    .iter()
                    .filter(|session| session.project_id == project.id)
                    .collect();
                ProjectView {
                    id: project.id.clone(),
                    title: project.title.clone(),
                    path: project.path.to_string_lossy().into_owned(),
                    group: project.group.clone(),
                    parent_id: project.parent_id.clone(),
                    is_group: project.is_group == Some(true),
                    icon: project.icon.clone(),
                    color: project.color.clone(),
                    default_agent: project.default_agent.map(|agent| {
                        convoy_core::provider::api::role_key(
                            &state.profiles,
                            agent,
                            project.default_acp_agent.as_deref(),
                            project.default_profile.as_deref(),
                        )
                    }),
                    branch_prefix: project.branch_prefix.clone(),
                    task_mode: project.task_mode.clone(),
                    auto_run_tasks: project.auto_run_tasks == Some(true),
                    qa: convoy_core::qa::configured(project),
                    qa_auto: project.qa_auto == Some(true) && convoy_core::qa::configured(project),
                    review_auto: project.review_auto == Some(true),
                    review_agent: project.review_agent.map(|agent| {
                        convoy_core::provider::api::role_key(
                            &state.profiles,
                            agent,
                            project.review_acp_agent.as_deref(),
                            project.review_profile.as_deref(),
                        )
                    }),
                    plan_first_default: project.plan_first_default == Some(true),
                    docs_auto: project.docs_auto == Some(true),
                    sessions: own.iter().filter(|session| !session.is_archived()).count(),
                    running: own
                        .iter()
                        .filter(|session| running.contains(&session.id))
                        .count(),
                }
            })
            .collect();
        let sessions = state
            .sessions
            .iter()
            .filter(|session| !session.is_archived())
            .map(|session| {
                view_of(
                    session,
                    running.contains(&session.id),
                    chats.running(&session.id),
                    state,
                    &accounts,
                )
            })
            .collect();
        Ok(WorkspaceView {
            projects,
            sessions,
            running: running.clone(),
            storage: storage.clone(),
        })
    })
}

/// The settings the front end needs to draw itself.
#[derive(Serialize)]
pub struct SettingsView {
    pub theme: String,
    pub default_agent: String,
    pub font_size: i64,
    pub scrollback: i64,
    pub claude_usage: bool,
    pub notifications: bool,
    pub keep_awake: String,
    pub hibernate_minutes: i64,
    pub shortcuts: std::collections::BTreeMap<String, String>,
    pub worktree_by_default: bool,
    pub branch_prefix: String,
    pub sort_projects: bool,
    pub yolo_claude: bool,
    pub yolo_codex: bool,
    pub review_template: String,
    pub notify_waiting: bool,
    pub notify_done: bool,
    pub notify_when_focused: bool,
    pub notification_sound: String,
    pub auto_trust: bool,
    pub connect_sessions: bool,
    pub agent_browser: bool,
    pub status_hooks: bool,
    pub git_status: bool,
    pub git_poll_seconds: i64,
    pub compact_sidebar: bool,
    /// `horizontal` or `vertical`.
    pub tab_layout: String,
    pub tab_grouping: bool,
    /// `left` or `right`, for the vertical tab column.
    pub tab_side: String,
    pub tab_auto_fold: bool,
    /// `left` or `right`, for the projects sidebar.
    pub sidebar_side: String,
    pub worktree_setup: String,
    pub worktree_shared: String,
    /// 0 keeps idle worktrees.
    pub worktree_idle_days: i64,
    pub archive_idle_days: i64,
    /// `chat` or `terminal`, for sessions that have not chosen.
    pub chat_view: bool,
    pub default_view: String,
    /// Each role's global instructions, as set.
    pub role_instructions: std::collections::BTreeMap<convoy_core::model::Role, String>,
    /// What each role does when nothing is set, for the fields' placeholders.
    pub role_builtins: std::collections::BTreeMap<convoy_core::model::Role, String>,
    pub storage: String,
}

#[tauri::command]
pub fn settings_read(workspace: State<'_, Workspace>) -> Result<SettingsView, String> {
    let storage = workspace.storage.root().to_string_lossy().into_owned();
    workspace.with(|workspace| {
        let settings = workspace.settings();
        Ok(SettingsView {
            theme: match settings.theme {
                convoy_core::model::Theme::Dark => "dark",
                convoy_core::model::Theme::Light => "light",
                convoy_core::model::Theme::System => "system",
            }
            .to_string(),
            default_agent: convoy_core::provider::api::role_key(
                &workspace.state().profiles,
                settings.default_agent,
                settings.default_acp_agent.as_deref(),
                settings.default_profile.as_deref(),
            ),
            font_size: settings.font_size,
            scrollback: settings.scrollback,
            claude_usage: settings.claude_usage,
            notifications: settings.notifications,
            keep_awake: match settings.keep_awake {
                convoy_core::model::KeepAwake::Off => "off",
                convoy_core::model::KeepAwake::Always => "always",
                convoy_core::model::KeepAwake::Sessions => "sessions",
            }
            .to_string(),
            hibernate_minutes: settings.hibernate_minutes,
            shortcuts: settings.shortcuts.clone(),
            worktree_by_default: settings.worktree_by_default,
            branch_prefix: settings.branch_prefix.clone(),
            sort_projects: settings.sort_projects,
            yolo_claude: settings.yolo_claude,
            yolo_codex: settings.yolo_codex,
            review_template: settings.review_template.clone(),
            notify_waiting: settings.notify_waiting,
            notify_done: settings.notify_done,
            notify_when_focused: settings.notify_when_focused,
            notification_sound: settings.notification_sound.clone(),
            auto_trust: settings.auto_trust,
            connect_sessions: settings.connect_sessions,
            agent_browser: settings.agent_browser,
            status_hooks: settings.status_hooks,
            git_status: settings.git_status,
            git_poll_seconds: settings.git_poll_seconds,
            compact_sidebar: settings.compact_sidebar,
            tab_layout: settings.tab_layout.clone(),
            tab_grouping: settings.tab_grouping,
            tab_side: settings.tab_side.clone(),
            tab_auto_fold: settings.tab_auto_fold,
            sidebar_side: settings.sidebar_side.clone(),
            worktree_setup: settings.worktree_setup.clone(),
            worktree_shared: settings.worktree_shared.clone(),
            chat_view: settings.chat_view,
            worktree_idle_days: settings.worktree_idle_days,
            archive_idle_days: settings.archive_idle_days,
            default_view: settings.view().to_string(),
            role_instructions: settings.role_instructions.clone(),
            role_builtins: convoy_core::model::Role::ALL
                .into_iter()
                .map(|role| (role, convoy_core::roles::builtin(role).to_string()))
                .collect(),
            storage: storage.clone(),
        })
    })
}

#[derive(serde::Deserialize)]
pub struct SettingsInput {
    pub theme: String,
    pub default_agent: String,
    pub font_size: i64,
    pub scrollback: i64,
    pub claude_usage: bool,
    pub notifications: bool,
    pub keep_awake: String,
    pub hibernate_minutes: i64,
    pub shortcuts: std::collections::BTreeMap<String, String>,
    // Newer settings are optional, so a page that predates them still saves.
    #[serde(default)]
    pub worktree_by_default: Option<bool>,
    #[serde(default)]
    pub branch_prefix: Option<String>,
    #[serde(default)]
    pub sort_projects: Option<bool>,
    #[serde(default)]
    pub yolo_claude: Option<bool>,
    #[serde(default)]
    pub yolo_codex: Option<bool>,
    #[serde(default)]
    pub review_template: Option<String>,
    #[serde(default)]
    pub notify_waiting: Option<bool>,
    #[serde(default)]
    pub notify_done: Option<bool>,
    #[serde(default)]
    pub notify_when_focused: Option<bool>,
    #[serde(default)]
    pub notification_sound: Option<String>,
    #[serde(default)]
    pub auto_trust: Option<bool>,
    #[serde(default)]
    pub agent_browser: Option<bool>,
    #[serde(default)]
    pub connect_sessions: Option<bool>,
    #[serde(default)]
    pub status_hooks: Option<bool>,
    #[serde(default)]
    pub git_status: Option<bool>,
    #[serde(default)]
    pub git_poll_seconds: Option<i64>,
    #[serde(default)]
    pub compact_sidebar: Option<bool>,
    #[serde(default)]
    pub tab_layout: Option<String>,
    #[serde(default)]
    pub tab_grouping: Option<bool>,
    #[serde(default)]
    pub tab_side: Option<String>,
    #[serde(default)]
    pub tab_auto_fold: Option<bool>,
    #[serde(default)]
    pub sidebar_side: Option<String>,
    #[serde(default)]
    pub worktree_setup: Option<String>,
    #[serde(default)]
    pub worktree_shared: Option<String>,
    #[serde(default)]
    pub chat_view: Option<bool>,
    #[serde(default)]
    pub worktree_idle_days: Option<i64>,
    pub archive_idle_days: Option<i64>,
    #[serde(default)]
    pub default_view: Option<String>,
    #[serde(default)]
    pub role_instructions: Option<std::collections::BTreeMap<convoy_core::model::Role, String>>,
}

#[tauri::command]
pub fn settings_save(input: SettingsInput, workspace: State<'_, Workspace>) -> Result<(), String> {
    use convoy_core::model::{KeepAwake, Theme};
    let theme = match input.theme.as_str() {
        "dark" => Theme::Dark,
        "light" => Theme::Light,
        "system" => Theme::System,
        other => return Err(format!("Unknown theme: {other}")),
    };
    let keep_awake = match input.keep_awake.as_str() {
        "off" => KeepAwake::Off,
        "always" => KeepAwake::Always,
        "sessions" => KeepAwake::Sessions,
        other => return Err(format!("Unknown keep-awake mode: {other}")),
    };
    workspace.act(|workspace| {
        // `claude`, `codex`, `acp:<id>` or a provider such as `deepseek`.
        let (default_agent, default_acp_agent, default_profile) =
            convoy_core::provider::api::resolve_key(
                &workspace.state().profiles,
                &input.default_agent,
            )?;
        workspace
            .save_settings(convoy_core::workspace::SettingsPatch {
                theme: Some(theme),
                default_agent: Some(default_agent),
                default_acp_agent,
                default_profile,
                acp_agents: None,
                font_size: Some(input.font_size),
                scrollback: Some(input.scrollback),
                claude_usage: Some(input.claude_usage),
                notifications: Some(input.notifications),
                keep_awake: Some(keep_awake),
                hibernate_minutes: Some(input.hibernate_minutes),
                shortcuts: Some(input.shortcuts),
                worktree_by_default: input.worktree_by_default,
                branch_prefix: input.branch_prefix,
                sort_projects: input.sort_projects,
                yolo_claude: input.yolo_claude,
                yolo_codex: input.yolo_codex,
                role_instructions: input.role_instructions,
                review_template: input.review_template,
                notify_waiting: input.notify_waiting,
                notify_done: input.notify_done,
                notify_when_focused: input.notify_when_focused,
                notification_sound: input.notification_sound,
                auto_trust: input.auto_trust,
                connect_sessions: input.connect_sessions,
                agent_browser: input.agent_browser,
                status_hooks: input.status_hooks,
                git_status: input.git_status,
                git_poll_seconds: input.git_poll_seconds,
                compact_sidebar: input.compact_sidebar,
                tab_layout: input.tab_layout,
                tab_grouping: input.tab_grouping,
                tab_side: input.tab_side,
                tab_auto_fold: input.tab_auto_fold,
                sidebar_side: input.sidebar_side,
                worktree_setup: input.worktree_setup,
                worktree_shared: input.worktree_shared,
                chat_view: input.chat_view,
                worktree_idle_days: input.worktree_idle_days,
                archive_idle_days: input.archive_idle_days,
                default_view: input.default_view,
            })
            .map(|_| ())
    })
}

#[cfg(test)]
mod tests {
    use super::Repositories;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    /// Two writers in one checkout is how an index lock is hit, or worse, how
    /// a stage and a discard interleave. One repository lets one through at a
    /// time; a different one does not wait.
    #[test]
    fn one_git_mutation_per_repository_at_a_time() {
        let repositories = Arc::new(Repositories::default());
        let inside = Arc::new(AtomicUsize::new(0));
        let most = Arc::new(AtomicUsize::new(0));

        let same: Vec<_> = (0..8)
            .map(|_| {
                let repositories = Arc::clone(&repositories);
                let inside = Arc::clone(&inside);
                let most = Arc::clone(&most);
                std::thread::spawn(move || {
                    repositories.with(std::path::Path::new("/one"), || {
                        let now = inside.fetch_add(1, Ordering::SeqCst) + 1;
                        most.fetch_max(now, Ordering::SeqCst);
                        std::thread::sleep(std::time::Duration::from_millis(20));
                        inside.fetch_sub(1, Ordering::SeqCst);
                    })
                })
            })
            .collect();
        for thread in same {
            thread.join().unwrap();
        }
        assert_eq!(
            most.load(Ordering::SeqCst),
            1,
            "two mutations ran in one repository at once"
        );

        // A second repository is not held up by the first.
        let held = Arc::clone(&repositories);
        let blocker = std::thread::spawn(move || {
            held.with(std::path::Path::new("/one"), || {
                std::thread::sleep(std::time::Duration::from_millis(300));
            })
        });
        std::thread::sleep(std::time::Duration::from_millis(50));
        let started = std::time::Instant::now();
        repositories.with(std::path::Path::new("/two"), || {});
        assert!(
            started.elapsed() < std::time::Duration::from_millis(200),
            "a different repository waited for the first"
        );
        blocker.join().unwrap();
    }
}

#[cfg(test)]
mod migration_tests {
    use super::*;
    use tauri::Manager;

    #[test]
    fn folders_and_reviews_survive_reopening_the_existing_workspace() {
        let directory =
            std::env::temp_dir().join(format!("convoy-flow-{}", convoy_core::workspace::new_id()));
        std::fs::create_dir_all(&directory).unwrap();
        let storage = Storage::new(directory.join("state"));
        let app = tauri::test::mock_app();
        app.manage(Workspace::at(storage.clone()));
        project::project_open(directory.to_string_lossy().into_owned(), app.state()).unwrap();
        project::project_open(directory.to_string_lossy().into_owned(), app.state()).unwrap();
        let project = app
            .state::<Workspace>()
            .with(|w| Ok(w.state().projects[0].id.clone()))
            .unwrap();
        let builder = tauri::async_runtime::block_on(session::session_create(
            project,
            "claude".into(),
            "Fix login".into(),
            "Handle expired tokens".into(),
            "sonnet".into(),
            Some("high".into()),
            None,
            Some("Where I left off".into()),
            None,
            None,
            None,
            None,
            None,
            None,
            app.state(),
        ))
        .unwrap();
        let notes = app
            .state::<Workspace>()
            .act(|w| Ok(w.session(&builder)?.notes.clone()))
            .unwrap();
        assert_eq!(
            notes.as_deref(),
            Some("Where I left off"),
            "the sheet's note is kept"
        );
        convoy_core::history::History::new(storage.history())
            .save(&builder, "Tests pass")
            .unwrap();
        let brief = session::review_brief(builder.clone(), app.state()).unwrap();
        let review =
            session::review_create(builder.clone(), brief, None, None, None, None, app.state())
                .unwrap();
        let reloaded = CoreWorkspace::load(storage.workspace_file()).unwrap();
        assert_eq!(reloaded.state().projects.len(), 1);
        assert_eq!(
            reloaded.session(&builder).unwrap().model.as_deref(),
            Some("sonnet")
        );
        assert_eq!(
            reloaded.session(&builder).unwrap().effort.as_deref(),
            Some("high")
        );
        assert_eq!(
            reloaded.session(&review).unwrap().agent,
            convoy_core::model::Agent::Codex
        );
        assert_eq!(
            convoy_core::review::builder_of(&reloaded, &review).unwrap(),
            builder
        );
        assert!(reloaded
            .session(&review)
            .unwrap()
            .prompt
            .contains("Tests pass"));
        assert_eq!(
            convoy_core::session::directory_for(&reloaded, &review).unwrap(),
            convoy_core::session::directory_for(&reloaded, &builder).unwrap()
        );
        drop(app);
        std::fs::remove_dir_all(&directory).unwrap();
    }
}

#[cfg(test)]
mod task_announcement_tests {
    use super::*;
    use std::sync::mpsc;
    use tauri::{Listener, Manager};

    fn input(project: &str, title: &str) -> planning::TaskFormInput {
        planning::TaskFormInput {
            id: None,
            project_id: project.into(),
            spec_id: None,
            title: title.into(),
            details: String::new(),
            findings: String::new(),
            agent: "claude".into(),
            mode: "none".into(),
            auto_review: false,
            skills: None,
        }
    }

    /// Whatever changes a task, and only that, says so with the projects it
    /// touched: the window's own call and a read that changes nothing.
    #[test]
    fn a_changed_task_is_announced_once_with_its_project_and_a_read_is_not() {
        let directory =
            std::env::temp_dir().join(format!("convoy-tasks-{}", convoy_core::workspace::new_id()));
        std::fs::create_dir_all(&directory).unwrap();
        let app = tauri::test::mock_app();
        app.manage(Workspace::at(Storage::new(directory.join("state"))));
        app.state::<Workspace>()
            .announce_tasks(app.handle().clone());
        let (tx, rx) = mpsc::channel::<String>();
        app.listen_any("tasks:changed", move |event| {
            tx.send(event.payload().to_string()).unwrap();
        });

        project::project_open(directory.to_string_lossy().into_owned(), app.state()).unwrap();
        let project = app
            .state::<Workspace>()
            .with(|w| Ok(w.state().projects[0].id.clone()))
            .unwrap();
        assert!(
            rx.try_recv().is_err(),
            "opening a project and reading change no task"
        );

        let id = planning::task_save(input(&project, "First"), app.state()).unwrap();
        assert_eq!(
            rx.recv_timeout(std::time::Duration::from_secs(2)).unwrap(),
            format!(r#"{{"projectIds":["{project}"]}}"#)
        );
        assert!(
            rx.recv_timeout(std::time::Duration::from_millis(200))
                .is_err(),
            "one announcement for one change"
        );

        app.state::<Workspace>()
            .with(|w| Ok(w.state().tasks.len()))
            .unwrap();
        assert!(
            rx.recv_timeout(std::time::Duration::from_millis(200))
                .is_err(),
            "a read is not a change"
        );

        planning::task_status(id, "review".into(), app.state()).unwrap();
        assert_eq!(
            rx.recv_timeout(std::time::Duration::from_secs(2)).unwrap(),
            format!(r#"{{"projectIds":["{project}"]}}"#)
        );
    }

    /// Only a write can have changed a task, and a write is told from a read by
    /// the file alone: nothing is hashed for a read.
    #[test]
    fn a_read_leaves_the_workspace_file_as_it_was_and_a_write_does_not() {
        let directory =
            std::env::temp_dir().join(format!("convoy-stamp-{}", convoy_core::workspace::new_id()));
        std::fs::create_dir_all(&directory).unwrap();
        let storage = Storage::new(directory.join("state"));
        let app = tauri::test::mock_app();
        app.manage(Workspace::at(storage.clone()));
        let workspace = app.state::<Workspace>();
        workspace.announce_tasks(app.handle().clone());
        project::project_open(directory.to_string_lossy().into_owned(), app.state()).unwrap();
        let project = workspace
            .with(|w| Ok(w.state().projects[0].id.clone()))
            .unwrap();

        let settled = Stamp::of(&storage.workspace_file());
        assert!(settled == workspace.seen.lock().unwrap().stamp);
        workspace.with(|w| Ok(w.state().tasks.len())).unwrap();
        assert!(
            settled == Stamp::of(&storage.workspace_file()),
            "a read does not touch the file"
        );
        assert!(settled == workspace.seen.lock().unwrap().stamp);

        planning::task_save(input(&project, "First"), app.state()).unwrap();
        let written = Stamp::of(&storage.workspace_file());
        assert!(written != settled, "a write is a new file");
        assert!(written == workspace.seen.lock().unwrap().stamp);
        assert_eq!(workspace.seen.lock().unwrap().digests.len(), 1);
        std::fs::remove_dir_all(&directory).ok();
    }
}
