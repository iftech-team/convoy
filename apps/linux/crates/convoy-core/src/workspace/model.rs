//! Typed mirror of `workspace.json` schema 3.
//!
//! The on-disk format is shared by every client, so they can all read the
//! same file. Two consequences shape every struct here:
//!
//! * `#[serde(flatten)] unknown` on every record. JavaScript keeps unknown keys
//!   for free through object spread; serde drops them silently. Without these
//!   maps a client would quietly delete fields a newer build wrote.
//! * `skip_serializing_if = "Option::is_none"`, because `JSON.stringify` omits
//!   `undefined` and several code paths (`delete task.sessionID`) rely on the
//!   key disappearing rather than becoming `null`.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::path::PathBuf;

pub type Unknown = Map<String, Value>;

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Agent {
    /// Gemini CLI was once offered too; a record still naming it reads as
    /// Claude, so an old workspace loads.
    #[serde(alias = "gemini")]
    Claude,
    Codex,
    /// Any agent that speaks the Agent Client Protocol; which one is the
    /// record's `acpAgent` (see [`crate::provider::acp_agents`]).
    Acp,
}

impl Agent {
    /// The agents with their own integration. ACP agents come from
    /// [`crate::provider::acp_agents::all`].
    pub const ALL: [Agent; 2] = [Agent::Claude, Agent::Codex];

    pub fn as_str(self) -> &'static str {
        match self {
            Agent::Claude => "claude",
            Agent::Codex => "codex",
            Agent::Acp => "acp",
        }
    }

    /// `claude` or `codex`. An ACP agent is never named without its id; see
    /// [`crate::provider::acp_agents::parse_key`].
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "claude" => Some(Agent::Claude),
            "codex" => Some(Agent::Codex),
            _ => None,
        }
    }

    /// The name people know it by. An ACP agent's own name is in its
    /// definition.
    pub fn label(self) -> &'static str {
        match self {
            Agent::Claude => "Claude Code",
            Agent::Codex => "Codex",
            Agent::Acp => "ACP agent",
        }
    }

    /// Who reviews its work when its project names no reviewer: Claude and
    /// Codex review each other, and Claude reviews any other agent.
    pub fn reviewer(self) -> Agent {
        match self {
            Agent::Claude => Agent::Codex,
            Agent::Codex | Agent::Acp => Agent::Claude,
        }
    }

    /// Whether Convoy reads this agent's own transcripts, hooks and
    /// accounts. ACP agents keep theirs private.
    pub fn is_native(self) -> bool {
        !matches!(self, Agent::Acp)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TaskStatus {
    Queued,
    Building,
    Review,
    /// Finished, and it opened a pull request: review happens there.
    Pr,
    /// Being tested: the project's checks and a QA agent, or a person.
    Testing,
    Changes,
    Done,
    Failed,
    /// Stuck: out of fix rounds, no verdict, or a stage failed. A person
    /// looks at it; nothing moves it on by itself.
    Attention,
    /// A planner is writing the plan; nothing is changed yet.
    Planning,
    /// The plan is written and waits for a person's approval.
    #[serde(rename = "plan_review")]
    PlanReview,
}

impl TaskStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            TaskStatus::Queued => "queued",
            TaskStatus::Building => "building",
            TaskStatus::Review => "review",
            TaskStatus::Pr => "pr",
            TaskStatus::Testing => "testing",
            TaskStatus::Changes => "changes",
            TaskStatus::Done => "done",
            TaskStatus::Failed => "failed",
            TaskStatus::Attention => "attention",
            TaskStatus::Planning => "planning",
            TaskStatus::PlanReview => "plan_review",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        [
            TaskStatus::Queued,
            TaskStatus::Building,
            TaskStatus::Review,
            TaskStatus::Pr,
            TaskStatus::Testing,
            TaskStatus::Changes,
            TaskStatus::Done,
            TaskStatus::Failed,
            TaskStatus::Attention,
            TaskStatus::Planning,
            TaskStatus::PlanReview,
        ]
        .into_iter()
        .find(|status| status.as_str() == value)
    }
}

/// The parts an agent plays in a task, each with its own instructions and
/// skills: see [`crate::roles`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Plan,
    Build,
    Review,
    Qa,
    Docs,
    /// Writes the pull request's title and description.
    Pr,
}

impl Role {
    pub const ALL: [Role; 6] = [
        Role::Plan,
        Role::Build,
        Role::Review,
        Role::Qa,
        Role::Pr,
        Role::Docs,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Role::Plan => "plan",
            Role::Build => "build",
            Role::Review => "review",
            Role::Qa => "qa",
            Role::Docs => "docs",
            Role::Pr => "pr",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        Role::ALL.into_iter().find(|role| role.as_str() == value)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PublishMode {
    #[default]
    None,
    Pr,
    Push,
}

impl PublishMode {
    pub fn as_str(self) -> &'static str {
        match self {
            PublishMode::None => "none",
            PublishMode::Pr => "pr",
            PublishMode::Push => "push",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        [PublishMode::None, PublishMode::Pr, PublishMode::Push]
            .into_iter()
            .find(|mode| mode.as_str() == value)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ActivityKind {
    Started,
    Resumed,
    Exited,
    Done,
    Waiting,
    Hibernated,
    Worktree,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Theme {
    Dark,
    Light,
    System,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum KeepAwake {
    Off,
    Always,
    Sessions,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct State {
    #[serde(rename = "schemaVersion")]
    pub schema_version: u8,
    pub projects: Vec<Project>,
    pub sessions: Vec<Session>,
    #[serde(default)]
    pub settings: Settings,
    #[serde(rename = "quickCommands", default)]
    pub quick_commands: Vec<QuickCommand>,
    #[serde(default)]
    pub specs: Vec<Spec>,
    #[serde(default)]
    pub tasks: Vec<Task>,
    #[serde(default)]
    pub profiles: Vec<Profile>,
    #[serde(default)]
    pub activity: Vec<ActivityEvent>,
    #[serde(flatten)]
    pub unknown: Unknown,
}

impl Default for State {
    fn default() -> Self {
        State {
            schema_version: 3,
            projects: Vec::new(),
            sessions: Vec::new(),
            settings: Settings::default(),
            quick_commands: Vec::new(),
            specs: Vec::new(),
            tasks: Vec::new(),
            profiles: Vec::new(),
            activity: Vec::new(),
            unknown: Map::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Project {
    pub id: String,
    pub title: String,
    pub path: PathBuf,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    /// The folder project this one was found inside, as on macOS: the
    /// sidebar nests it under that row.
    #[serde(rename = "parentID", default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    /// A folder of projects, whose row folds its children away. It is still
    /// a project, so agents can work from it.
    #[serde(rename = "isGroup", default, skip_serializing_if = "Option::is_none")]
    pub is_group: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(
        rename = "setupCommand",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub setup_command: Option<String>,
    #[serde(
        rename = "sharedPaths",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub shared_paths: Option<String>,
    #[serde(
        rename = "reviewTemplate",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub review_template: Option<String>,
    /// Preselected for this project's new sessions and tasks; `None` follows
    /// the global default.
    #[serde(
        rename = "defaultAgent",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub default_agent: Option<Agent>,
    /// The ACP agent, when `default_agent` is [`Agent::Acp`].
    #[serde(
        rename = "defaultAcpAgent",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub default_acp_agent: Option<String>,
    /// The account the default agent runs on: a provider's, such as DeepSeek.
    #[serde(
        rename = "defaultProfile",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub default_profile: Option<String>,
    /// What new worktrees start from; `None` is the current HEAD.
    #[serde(rename = "baseRef", default, skip_serializing_if = "Option::is_none")]
    pub base_ref: Option<String>,
    /// Overrides the global branch prefix.
    #[serde(
        rename = "branchPrefix",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub branch_prefix: Option<String>,
    /// How this project's new tasks finish: `pr`, `push` or `none`.
    #[serde(rename = "taskMode", default, skip_serializing_if = "Option::is_none")]
    pub task_mode: Option<String>,
    /// Start the next queued task when one finishes.
    #[serde(
        rename = "autoRunTasks",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub auto_run_tasks: Option<bool>,
    /// The project's own checks for QA, one shell command per line.
    #[serde(
        rename = "testCommands",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub test_commands: Option<String>,
    /// The agent that tests a task end to end after the checks; `None` runs
    /// the checks only.
    #[serde(rename = "qaAgent", default, skip_serializing_if = "Option::is_none")]
    pub qa_agent: Option<Agent>,
    /// The agent that reviews this project's work, by hand or in the
    /// pipeline; `None` is the other agent from the builder's.
    #[serde(
        rename = "reviewAgent",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub review_agent: Option<Agent>,
    /// The account the QA agent runs on: a provider's, such as DeepSeek.
    #[serde(rename = "qaProfile", default, skip_serializing_if = "Option::is_none")]
    pub qa_profile: Option<String>,
    /// The account the reviewer runs on.
    #[serde(
        rename = "reviewProfile",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub review_profile: Option<String>,
    /// The ACP agent, when `qa_agent` is [`Agent::Acp`].
    #[serde(
        rename = "qaAcpAgent",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub qa_acp_agent: Option<String>,
    /// The ACP agent, when `review_agent` is [`Agent::Acp`].
    #[serde(
        rename = "reviewAcpAgent",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub review_acp_agent: Option<String>,
    /// Start QA when a task's builder finishes cleanly.
    #[serde(rename = "qaAuto", default, skip_serializing_if = "Option::is_none")]
    pub qa_auto: Option<bool>,
    /// Minutes each check may take; 15 when unset.
    #[serde(rename = "qaTimeout", default, skip_serializing_if = "Option::is_none")]
    pub qa_timeout: Option<u32>,
    /// Instructions for each role in this project; a role left out follows
    /// the global ones. `reviewTemplate` still counts as the reviewer's.
    #[serde(
        rename = "roleInstructions",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub role_instructions: Option<BTreeMap<Role, String>>,
    /// Rounds of automatic fixes after a failed review or QA before the task
    /// needs attention; 2 when unset.
    #[serde(
        rename = "maxFixRounds",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub max_fix_rounds: Option<u32>,
    /// Dollars one task may spend, its review and QA included, before it
    /// stops and needs attention; no limit when unset.
    #[serde(
        rename = "budgetTask",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub budget_task: Option<f64>,
    /// Dollars the project may spend in a day before its queue pauses.
    #[serde(rename = "budgetDay", default, skip_serializing_if = "Option::is_none")]
    pub budget_day: Option<f64>,
    /// Times a task whose agent crashed is retried by itself, in the same
    /// conversation and told what happened, before the queue pauses; none
    /// when unset.
    #[serde(
        rename = "taskRetries",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub task_retries: Option<u32>,
    /// New tasks are reviewed automatically.
    #[serde(
        rename = "reviewAuto",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub review_auto: Option<bool>,
    /// New tasks start with a plan.
    #[serde(
        rename = "planFirstDefault",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub plan_first_default: Option<bool>,
    /// Plans are approved without waiting for a person.
    #[serde(
        rename = "planAutoApprove",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub plan_auto_approve: Option<bool>,
    /// Where task documents go, outside the repository; Convoy's own data
    /// folder when unset.
    #[serde(rename = "docsDir", default, skip_serializing_if = "Option::is_none")]
    pub docs_dir: Option<PathBuf>,
    /// Write the task document once QA passes.
    #[serde(rename = "docsAuto", default, skip_serializing_if = "Option::is_none")]
    pub docs_auto: Option<bool>,
    /// Each task builds in a worktree of its own, set up with the project's
    /// shared paths and setup command.
    #[serde(
        rename = "taskWorktrees",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub task_worktrees: Option<bool>,
    /// Tasks the queue runs at once; 1 when unset, and 1 without worktrees.
    #[serde(
        rename = "maxParallel",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub max_parallel: Option<u32>,
    /// Convoy publishes a task once review and QA pass, rather than its
    /// builder as it finishes.
    #[serde(
        rename = "convoyPublishes",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub convoy_publishes: Option<bool>,
    /// `gh` or `glab`; read from the remote's host when unset.
    #[serde(rename = "prCli", default, skip_serializing_if = "Option::is_none")]
    pub pr_cli: Option<String>,
    /// The QA environment its tasks test in, by name: projects that share a
    /// name — one local database, say — run one QA at a time.
    #[serde(
        rename = "qaEnvironment",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub qa_environment: Option<String>,
    /// Who does each stage, with which model and effort: [`crate::stage_agent`].
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub stages: crate::stage_agent::Stages,
    #[serde(flatten)]
    pub unknown: Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Session {
    pub id: String,
    #[serde(rename = "projectID")]
    pub project_id: String,
    pub agent: Agent,
    /// Which ACP agent, when `agent` is [`Agent::Acp`].
    #[serde(rename = "acpAgent", default, skip_serializing_if = "Option::is_none")]
    pub acp_agent: Option<String>,
    pub title: String,
    pub prompt: String,
    #[serde(rename = "providerID")]
    pub provider_id: String,
    pub started: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// How hard the agent thinks: `--effort` for Claude, the reasoning
    /// effort for Codex. `None` keeps the agent's own default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived: Option<bool>,
    /// When it last came back from the archive (ISO 8601): being taken out
    /// counts as use, or it would go straight back.
    #[serde(
        rename = "unarchivedAt",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub unarchived_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned: Option<bool>,
    #[serde(
        rename = "workingDirectory",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub working_directory: Option<PathBuf>,
    #[serde(rename = "agentHome", default, skip_serializing_if = "Option::is_none")]
    pub agent_home: Option<PathBuf>,
    #[serde(
        rename = "ownsWorktree",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub owns_worktree: Option<bool>,
    #[serde(
        rename = "worktreeRemoved",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub worktree_removed: Option<bool>,
    #[serde(rename = "reviewOf", default, skip_serializing_if = "Option::is_none")]
    pub review_of: Option<String>,
    /// When Convoy made it (ISO 8601), for listing the newest first. Older
    /// sessions, and conversations imported from history, have none.
    #[serde(rename = "createdAt", default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    /// The task this session tests, when it is a QA run; see `crate::qa`.
    #[serde(rename = "qaOf", default, skip_serializing_if = "Option::is_none")]
    pub qa_of: Option<String>,
    /// Sent once when the session is next resumed, then cleared: QA's
    /// findings for a builder that was not running when they came.
    #[serde(
        rename = "resumePrompt",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub resume_prompt: Option<String>,
    #[serde(rename = "taskID", default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(rename = "profileID", default, skip_serializing_if = "Option::is_none")]
    pub profile_id: Option<String>,
    /// How the session is shown: `chat` or `terminal`. `None` follows
    /// [`Settings::default_view`], so a session never switched keeps tracking
    /// the setting.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub view: Option<String>,
    /// The manager session that started this one as a helper. A helper
    /// belongs to its manager's project; one whose manager is gone is an
    /// ordinary session.
    #[serde(rename = "parentID", default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    /// A manager can start helper sessions from its own shell. Helpers are
    /// never managers themselves.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manager: Option<bool>,
    /// A supervisor is a manager that also follows every other session and
    /// task of the workspace: it reads where they stand, starts a stopped
    /// one again, writes to a running one and starts or stops a queue.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supervisor: Option<bool>,
    /// Skills attached, by id, in the order they were picked. They become
    /// the agent's instructions when it next starts; see [`crate::skills`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skills: Option<Vec<String>>,
    /// Folders the agent may work in besides its own: the other
    /// repositories of a task that spans several (`--add-dir`).
    #[serde(rename = "addDirs", default, skip_serializing_if = "Option::is_none")]
    pub add_dirs: Option<Vec<PathBuf>>,
    /// Claude Code's permission mode for it, such as `plan` for a planner
    /// that may only read; none is Claude's own default.
    #[serde(
        rename = "permissionMode",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub permission_mode: Option<String>,
    #[serde(flatten)]
    pub unknown: Unknown,
}

/// The two ways a session can be shown. Anything else on disk — a value a
/// newer build wrote — reads as the default rather than failing the file.
pub const VIEWS: &[&str] = &["chat", "terminal"];

impl Session {
    /// The skills attached, in order; none is empty.
    pub fn skill_ids(&self) -> &[String] {
        self.skills.as_deref().unwrap_or(&[])
    }

    /// A minimal session record. `Workspace::add_session` is the normal way to
    /// create one; this exists for callers that need a value before it is
    /// stored, such as a launch preview or a test.
    pub fn new(project_id: impl Into<String>, agent: Agent, title: impl Into<String>) -> Self {
        Session {
            id: String::new(),
            project_id: project_id.into(),
            agent,
            acp_agent: None,
            title: title.into(),
            prompt: String::new(),
            provider_id: String::new(),
            started: false,
            model: None,
            effort: None,
            notes: None,
            branch: None,
            archived: None,
            unarchived_at: None,
            pinned: None,
            working_directory: None,
            agent_home: None,
            owns_worktree: None,
            worktree_removed: None,
            review_of: None,
            created_at: None,
            qa_of: None,
            resume_prompt: None,
            task_id: None,
            profile_id: None,
            view: None,
            parent_id: None,
            manager: None,
            supervisor: None,
            skills: None,
            add_dirs: None,
            permission_mode: None,
            unknown: Map::new(),
        }
    }

    /// `chat` or `terminal`: the session's own choice when it made a valid
    /// one, otherwise the settings default. With the chat turned off, only an
    /// ACP agent, which may have no terminal of its own, still has one.
    pub fn shown_as<'a>(&'a self, settings: &'a Settings) -> &'a str {
        if !settings.chat_view && self.agent != Agent::Acp {
            return "terminal";
        }
        self.view
            .as_deref()
            .filter(|view| VIEWS.contains(view))
            .unwrap_or_else(|| settings.view())
    }

    pub fn is_archived(&self) -> bool {
        self.archived.unwrap_or(false)
    }

    pub fn is_pinned(&self) -> bool {
        self.pinned.unwrap_or(false)
    }

    pub fn owns_worktree(&self) -> bool {
        self.owns_worktree.unwrap_or(false)
    }

    pub fn worktree_removed(&self) -> bool {
        self.worktree_removed.unwrap_or(false)
    }

    pub fn is_manager(&self) -> bool {
        self.manager.unwrap_or(false)
    }

    pub fn is_supervisor(&self) -> bool {
        self.is_manager() && self.supervisor.unwrap_or(false)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Spec {
    pub id: String,
    #[serde(rename = "projectID")]
    pub project_id: String,
    pub title: String,
    pub problem: String,
    pub requirements: String,
    pub acceptance: String,
    pub constraints: String,
    pub plan: String,
    pub revision: u64,
    #[serde(
        rename = "approvedRevision",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub approved_revision: Option<u64>,
    #[serde(flatten)]
    pub unknown: Unknown,
}

impl Spec {
    pub fn approved(&self) -> bool {
        self.approved_revision == Some(self.revision)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Task {
    pub id: String,
    #[serde(rename = "projectID")]
    pub project_id: String,
    pub title: String,
    pub details: String,
    pub findings: String,
    pub agent: Agent,
    /// Which ACP agent, when `agent` is [`Agent::Acp`].
    #[serde(rename = "acpAgent", default, skip_serializing_if = "Option::is_none")]
    pub acp_agent: Option<String>,
    pub status: TaskStatus,
    #[serde(default)]
    pub mode: PublishMode,
    #[serde(rename = "autoReview", default, skip_serializing_if = "is_false")]
    pub auto_review: bool,
    #[serde(rename = "specID", default, skip_serializing_if = "Option::is_none")]
    pub spec_id: Option<String>,
    #[serde(rename = "sessionID", default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(
        rename = "specRevision",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub spec_revision: Option<u64>,
    #[serde(rename = "lastError", default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    /// CLI model for the task's session; `None` is the agent's default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Effort for the task's session; `None` is the agent's default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    /// Set when the task was imported from Linear or Jira.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<crate::integrations::IssueSource>,
    /// The pull request its session opened, as the agent printed it.
    #[serde(rename = "prURL", default, skip_serializing_if = "Option::is_none")]
    pub pr_url: Option<String>,
    /// Tasks of the same project that must be done before this one; the
    /// queue passes it by until they are.
    #[serde(rename = "dependsOn", default, skip_serializing_if = "Vec::is_empty")]
    pub depends_on: Vec<String>,
    /// Tasks, of any project, its agent reads before starting: their
    /// details, branch and pull request go into its brief. Kept on both
    /// sides.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub related: Vec<String>,
    /// The account its session signs in with; none is the system login.
    #[serde(rename = "profileID", default, skip_serializing_if = "Option::is_none")]
    pub profile_id: Option<String>,
    /// Skills its session is started with, by id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skills: Option<Vec<String>>,
    /// What its tracker still has to hear, and how the last push went.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sync: Option<crate::integrations::sync::SyncState>,
    /// Its latest QA run: the checks, then the QA agent's verdict.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub qa: Option<crate::qa::QaRun>,
    /// The current round of fixes; 0 is the first build.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub round: u32,
    /// Retries since it last failed: by hand or by the project's automatic
    /// retries. A run that ends well starts the count again.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub attempts: u32,
    /// Who started its latest build: `you`, `queue`, `retry`, or
    /// `auto-retry`. Shown as why its agent runs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_by: Option<String>,
    /// How long each stage has worked ([`crate::stage_time`]).
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub times: std::collections::BTreeMap<String, crate::stage_time::StageTime>,
    /// The run its builder reports on: the completion file it writes is
    /// named after it ([`crate::stage`]). Cleared once that is read.
    #[serde(rename = "stageRun", default, skip_serializing_if = "Option::is_none")]
    pub stage_run: Option<String>,
    /// What the builder said it did, from its last completion file.
    #[serde(
        rename = "buildSummary",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub build_summary: Option<String>,
    /// Its latest review, as the reviewer's verdict.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review: Option<crate::pipeline::ReviewRun>,
    /// A plan is written and approved before anything is built.
    #[serde(rename = "planFirst", default, skip_serializing_if = "is_false")]
    pub plan_first: bool,
    /// Overrides the project's plan auto-approval.
    #[serde(
        rename = "planAutoApprove",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub plan_auto_approve: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan: Option<crate::plan::PlanRun>,
    /// Documents written for it: the last stage of its work.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub docs: Vec<crate::task_docs::TaskDoc>,
    /// Its latest documentation run.
    #[serde(rename = "docsRun", default, skip_serializing_if = "Option::is_none")]
    pub docs_run: Option<crate::task_docs::DocsRun>,
    /// Its latest publication by Convoy.
    #[serde(
        rename = "publishRun",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub publish_run: Option<crate::publish::PublishRun>,
    /// The pull request's title and description, as its author wrote them.
    #[serde(rename = "prTitle", default, skip_serializing_if = "Option::is_none")]
    pub pr_title: Option<String>,
    #[serde(rename = "prBody", default, skip_serializing_if = "Option::is_none")]
    pub pr_body: Option<String>,
    /// Its issue's files, downloaded for its agents to open.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<TaskAttachment>,
    /// Other projects — repositories — this task changes too.
    #[serde(
        rename = "extraProjects",
        default,
        skip_serializing_if = "Vec::is_empty"
    )]
    pub extra_projects: Vec<String>,
    /// The worktrees made in them for it, on the task's branch.
    #[serde(
        rename = "extraCheckouts",
        default,
        skip_serializing_if = "Vec::is_empty"
    )]
    pub extra_checkouts: Vec<ExtraCheckout>,
    /// The requests opened in them.
    #[serde(rename = "extraPrURLs", default, skip_serializing_if = "Vec::is_empty")]
    pub extra_pr_urls: Vec<String>,
    /// Who does a stage of this task where it is not whom its project says: [`crate::stage_agent`].
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub stages: crate::stage_agent::Stages,
    #[serde(flatten)]
    pub unknown: Unknown,
}

/// A worktree of another repository a task changes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExtraCheckout {
    #[serde(rename = "projectID")]
    pub project_id: String,
    pub directory: PathBuf,
    pub branch: String,
}

/// A file of a task's issue, kept on this machine.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskAttachment {
    pub name: String,
    pub path: PathBuf,
}

fn is_zero(value: &u32) -> bool {
    *value == 0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Profile {
    pub id: String,
    pub label: String,
    pub agent: Agent,
    /// A model provider this Claude account runs on instead of Anthropic,
    /// such as `deepseek`; see [`crate::provider::api`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(flatten)]
    pub unknown: Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuickCommand {
    pub id: String,
    pub title: String,
    pub text: String,
    pub submit: bool,
    #[serde(rename = "projectID", default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(flatten)]
    pub unknown: Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ActivityEvent {
    pub id: String,
    pub at: String,
    pub kind: ActivityKind,
    #[serde(rename = "sessionID")]
    pub session_id: String,
    pub title: String,
    pub detail: String,
    #[serde(flatten)]
    pub unknown: Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Settings {
    #[serde(rename = "fontSize", default = "default_font_size")]
    pub font_size: i64,
    #[serde(default = "default_scrollback")]
    pub scrollback: i64,
    #[serde(default = "default_theme")]
    pub theme: Theme,
    #[serde(rename = "defaultAgent", default = "default_agent")]
    pub default_agent: Agent,
    /// The ACP agent, when `default_agent` is [`Agent::Acp`].
    #[serde(
        rename = "defaultAcpAgent",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub default_acp_agent: Option<String>,
    /// The account the default agent runs on: a provider's, such as DeepSeek.
    #[serde(
        rename = "defaultProfile",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub default_profile: Option<String>,
    /// ACP agents the user added, or shipped ones they changed.
    #[serde(rename = "acpAgents", default, skip_serializing_if = "Vec::is_empty")]
    pub acp_agents: Vec<crate::provider::acp_agents::AcpAgentDef>,
    #[serde(default)]
    pub notifications: bool,
    #[serde(rename = "keepAwake", default = "default_keep_awake")]
    pub keep_awake: KeepAwake,
    #[serde(rename = "hibernateMinutes", default)]
    pub hibernate_minutes: i64,
    #[serde(default)]
    pub shortcuts: BTreeMap<String, String>,
    #[serde(rename = "claudeUsage", default)]
    pub claude_usage: bool,
    /// Start new sessions in their own git worktree.
    #[serde(rename = "worktreeByDefault", default)]
    pub worktree_by_default: bool,
    /// Prepended to generated branch names, e.g. `feature` → `feature/fix-login`.
    #[serde(rename = "branchPrefix", default)]
    pub branch_prefix: String,
    #[serde(rename = "sortProjects", default)]
    pub sort_projects: bool,
    /// `--dangerously-skip-permissions` for Claude Code.
    #[serde(rename = "yoloClaude", default)]
    pub yolo_claude: bool,
    /// `--dangerously-bypass-approvals-and-sandbox` for Codex.
    #[serde(rename = "yoloCodex", default)]
    pub yolo_codex: bool,
    /// The review brief's instructions unless a project sets its own.
    #[serde(rename = "reviewTemplate", default)]
    pub review_template: String,
    /// Each role's instructions unless a project sets its own.
    #[serde(
        rename = "roleInstructions",
        default,
        skip_serializing_if = "BTreeMap::is_empty"
    )]
    pub role_instructions: BTreeMap<Role, String>,
    #[serde(rename = "notifyWaiting", default = "yes")]
    pub notify_waiting: bool,
    #[serde(rename = "notifyDone", default = "yes")]
    pub notify_done: bool,
    /// Notify even while the window has focus.
    #[serde(rename = "notifyWhenFocused", default)]
    pub notify_when_focused: bool,
    /// `default`, `none`, or a system sound name such as `Glass`.
    #[serde(rename = "notificationSound", default = "default_sound")]
    pub notification_sound: String,
    /// Mark a session's folder trusted for its agent before launch.
    #[serde(rename = "autoTrust", default = "yes")]
    pub auto_trust: bool,
    /// Every session knows its project's others and its own task's steps,
    /// and can write to them; see [`crate::peers`].
    #[serde(rename = "connectSessions", default = "yes")]
    pub connect_sessions: bool,
    /// Give every session the agents' browser ([`crate::browser`]).
    #[serde(rename = "agentBrowser", default)]
    pub agent_browser: bool,
    /// Claude's per-session status hooks (working / waiting / done).
    #[serde(rename = "statusHooks", default = "yes")]
    pub status_hooks: bool,
    /// Show branch and changed-file counts.
    #[serde(rename = "gitStatus", default = "yes")]
    pub git_status: bool,
    /// Seconds between Git refreshes; 0 refreshes only on demand.
    #[serde(rename = "gitPollSeconds", default = "default_git_poll")]
    pub git_poll_seconds: i64,
    /// Sidebar rows without the second line of detail.
    #[serde(rename = "compactSidebar", default = "yes")]
    pub compact_sidebar: bool,
    /// Where open tabs are listed: `horizontal`, a bar along the top, or
    /// `vertical`, a column beside the content.
    #[serde(rename = "tabLayout", default = "default_tab_layout")]
    pub tab_layout: String,
    /// Tabs drawn together under a header per project, which can be folded.
    #[serde(rename = "tabGrouping", default = "yes")]
    pub tab_grouping: bool,
    /// The side of the content the vertical tab column sits on: `left` or `right`.
    #[serde(rename = "tabSide", default = "default_tab_side")]
    pub tab_side: String,
    /// Fold every other project's tabs when a tab of another project opens.
    #[serde(rename = "tabAutoFold", default)]
    pub tab_auto_fold: bool,
    /// The side of the window the projects sidebar sits on: `left` or `right`.
    #[serde(rename = "sidebarSide", default = "default_sidebar_side")]
    pub sidebar_side: String,
    /// Run in every new worktree, before the project's own command.
    #[serde(rename = "worktreeSetup", default)]
    pub worktree_setup: String,
    /// Paths copied into every new worktree, one per line, before the project's.
    #[serde(rename = "worktreeShared", default)]
    pub worktree_shared: String,
    /// Offer the chat as a second way to show a session. Off, Claude Code and
    /// Codex always open in the terminal, whatever a session chose before.
    #[serde(rename = "chatView", default)]
    pub chat_view: bool,
    /// Days without use after which a worktree is removed; its branch stays.
    /// 0 keeps it until its work is finished.
    #[serde(rename = "worktreeIdleDays", default = "default_worktree_idle")]
    pub worktree_idle_days: i64,
    /// Days without use after which a session moves to the archive by itself;
    /// see [`crate::cleanup::set_aside`]. 0 leaves that to the person.
    #[serde(rename = "archiveIdleDays", default = "default_archive_idle")]
    pub archive_idle_days: i64,
    /// How new sessions are shown: `chat` or `terminal`.
    #[serde(rename = "defaultView", default = "default_view")]
    pub default_view: String,
    #[serde(flatten)]
    pub unknown: Unknown,
}

fn yes() -> bool {
    true
}

/// The terminal: the agents' own interface, which every feature of theirs
/// works in. Chat is a choice in Settings.
fn default_view() -> String {
    "terminal".into()
}

impl Settings {
    /// [`Settings::default_view`] when it is one of [`VIEWS`], else `terminal`.
    pub fn view(&self) -> &str {
        if VIEWS.contains(&self.default_view.as_str()) {
            &self.default_view
        } else {
            "terminal"
        }
    }
}

/// The places open tabs can be listed.
pub const TAB_LAYOUTS: &[&str] = &["horizontal", "vertical"];
/// The sides the vertical tab column can sit on.
pub const TAB_SIDES: &[&str] = &["left", "right"];
/// The sides the projects sidebar can sit on.
pub const SIDEBAR_SIDES: &[&str] = &["left", "right"];

fn default_tab_layout() -> String {
    "horizontal".into()
}

fn default_tab_side() -> String {
    "left".into()
}

fn default_sidebar_side() -> String {
    "left".into()
}

fn default_sound() -> String {
    "default".into()
}

fn default_git_poll() -> i64 {
    10
}

fn default_worktree_idle() -> i64 {
    14
}

fn default_archive_idle() -> i64 {
    14
}

/// The sounds a notification may play. `default` is the system's own; the
/// named ones are macOS system sounds and are offered only there.
pub const NOTIFICATION_SOUNDS: &[&str] = &[
    "default",
    "none",
    "Basso",
    "Blow",
    "Bottle",
    "Frog",
    "Funk",
    "Glass",
    "Hero",
    "Morse",
    "Ping",
    "Pop",
    "Purr",
    "Sosumi",
    "Submarine",
    "Tink",
];

/// 13 points, the macOS app's terminal size.
fn default_font_size() -> i64 {
    13
}
fn default_scrollback() -> i64 {
    10_000
}
fn default_theme() -> Theme {
    Theme::Dark
}
fn default_agent() -> Agent {
    Agent::Claude
}
fn default_keep_awake() -> KeepAwake {
    KeepAwake::Off
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            font_size: default_font_size(),
            scrollback: default_scrollback(),
            theme: default_theme(),
            default_agent: default_agent(),
            default_acp_agent: None,
            default_profile: None,
            acp_agents: Vec::new(),
            notifications: false,
            keep_awake: default_keep_awake(),
            hibernate_minutes: 0,
            shortcuts: BTreeMap::new(),
            claude_usage: false,
            worktree_by_default: false,
            branch_prefix: String::new(),
            sort_projects: false,
            yolo_claude: false,
            yolo_codex: false,
            review_template: String::new(),
            role_instructions: BTreeMap::new(),
            notify_waiting: true,
            notify_done: true,
            notify_when_focused: false,
            notification_sound: default_sound(),
            auto_trust: true,
            connect_sessions: true,
            agent_browser: false,
            status_hooks: true,
            git_status: true,
            git_poll_seconds: default_git_poll(),
            compact_sidebar: true,
            tab_layout: default_tab_layout(),
            tab_grouping: true,
            tab_side: default_tab_side(),
            tab_auto_fold: false,
            sidebar_side: default_sidebar_side(),
            worktree_setup: String::new(),
            worktree_shared: String::new(),
            chat_view: false,
            worktree_idle_days: default_worktree_idle(),
            archive_idle_days: default_archive_idle(),
            default_view: default_view(),
            unknown: Map::new(),
        }
    }
}

/// The actions that may carry a user-defined accelerator. The first seven
/// are the original set; the rest follow the macOS app's.
pub const SHORTCUT_ACTIONS: &[&str] = &[
    "palette",
    "newSession",
    "files",
    "next",
    "previous",
    "settings",
    "search",
    "resume",
    "stop",
    "sleep",
    "pin",
    "edit",
    "review",
    "feedback",
    "quick",
    "split",
    "openFolder",
    "newTask",
    "newSpec",
    "importIssues",
    "sessionsTab",
    "reviewsTab",
    "specsTab",
    "tasksTab",
    "docsTab",
    "closeTab",
    "sidebar",
    "layout1",
    "layout2",
    "layout4",
    "paneNext",
    "panePrevious",
    "paneClose",
    "activity",
    "approvals",
    "nextTab",
    "previousTab",
    "reveal",
    "copyPath",
    "gitRefresh",
    "theme",
    "wake",
    "limits",
    "limitsRefresh",
    "switcher",
    "reopenTab",
    "home",
    "back",
    "forward",
    "dashboard",
    "fileList",
    "browser",
    "shell",
    "projectRefresh",
    "moveTabLeft",
    "moveTabRight",
    "searchAll",
    "claudeUsage",
    "automationsTab",
    "usage",
    "foldTabs",
    "foldOtherTabs",
    "projects",
];
