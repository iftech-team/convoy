//! `convoy.json`: a project's settings, checked into its repository so every
//! person who opens it in Convoy gets the same setup, test and run commands,
//! shared files, base branch and role instructions.
//!
//! The file fills gaps; it never overrides. What a person set for the project
//! in Convoy wins, then the file, then the global settings, then the
//! built-in defaults. Nothing is written back to the file or to
//! `workspace.json`: the file is read where its values are needed.
//!
//! ```json
//! {
//!   "$schema": "https://raw.githubusercontent.com/iftech-team/convoy/main/docs/convoy.schema.json",
//!   "setup": ["composer install", "php artisan key:generate"],
//!   "run": "php artisan serve --port=$CONVOY_PORT",
//!   "test": "vendor/bin/phpunit",
//!   "cleanup": "docker compose down",
//!   "shared": [".env", "storage/oauth-private.key"],
//!   "base": "origin/develop",
//!   "branchPrefix": "feature",
//!   "maxFixRounds": 3,
//!   "roles": { "review": "Check every query for an index." }
//! }
//! ```

use crate::model::{Project, Role};
use crate::Result;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

pub const NAME: &str = "convoy.json";

/// A section left at its defaults is not written.
fn empty<T: Default + PartialEq>(value: &T) -> bool {
    *value == T::default()
}

/// A command or several, one per line or one per entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Commands {
    One(String),
    Many(Vec<String>),
}

impl Commands {
    /// One command per line, empty ones dropped.
    pub fn text(&self) -> String {
        let lines: Vec<String> = match self {
            Commands::One(text) => text.lines().map(str::to_string).collect(),
            Commands::Many(list) => list.clone(),
        };
        lines
            .iter()
            .map(|line| line.trim())
            .filter(|line| !line.is_empty())
            .collect::<Vec<_>>()
            .join("\n")
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectFile {
    #[serde(rename = "$schema", skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    pub setup: Option<Commands>,
    pub run: Option<String>,
    pub test: Option<Commands>,
    pub cleanup: Option<Commands>,
    pub shared: Vec<String>,
    pub base: Option<String>,
    pub branch_prefix: Option<String>,
    pub max_fix_rounds: Option<u32>,
    /// Spending limits, in dollars.
    #[serde(skip_serializing_if = "empty")]
    pub budget: Budget,
    /// How a task goes from plan to document.
    #[serde(skip_serializing_if = "empty")]
    pub pipeline: Pipeline,
    /// By role: `plan`, `build`, `review`, `qa`, `docs`, `pr`.
    pub roles: BTreeMap<Role, String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct Budget {
    /// One task, its review and QA included.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task: Option<f64>,
    /// The project in one day.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub day: Option<f64>,
}

/// The stages a task goes through, as the project's settings describe
/// them: each fills the setting of the same meaning when the person has not
/// set it in Convoy. The stages run on Convoy's own engine, which records
/// where each task is, so a run goes on after Convoy restarts.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct Pipeline {
    #[serde(skip_serializing_if = "empty")]
    pub plan: PlanStage,
    #[serde(skip_serializing_if = "empty")]
    pub build: BuildStage,
    #[serde(skip_serializing_if = "empty")]
    pub review: AgentStage,
    #[serde(skip_serializing_if = "empty")]
    pub qa: QaStage,
    #[serde(skip_serializing_if = "empty")]
    pub publish: PublishStage,
    #[serde(skip_serializing_if = "empty")]
    pub docs: DocsStage,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanStage {
    /// New tasks are planned before they are built.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first: Option<bool>,
    /// A person approves the plan before building starts.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ask: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct BuildStage {
    /// `claude`, `codex` or `acp:<id>`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    /// Each task in a worktree of its own.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worktrees: Option<bool>,
    /// Tasks built at once.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parallel: Option<u32>,
    /// Queued tasks start by themselves.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_run: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentStage {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub on: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct QaStage {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub on: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    /// Minutes a QA agent may take.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timeout: Option<u32>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct PublishStage {
    /// `pr`, `push` or `none` (a person publishes).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    /// Convoy pushes and opens the request, not the agent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub by_convoy: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct DocsStage {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub on: Option<bool>,
}

fn agent_of(key: &Option<String>) -> Option<(crate::model::Agent, Option<String>)> {
    crate::provider::acp_agents::parse_key(key.as_deref()?.trim())
}

/// The pipeline's stages over the project's own settings: only what the
/// project leaves unset is filled.
fn overlay_pipeline(out: &mut Project, stages: &Pipeline) {
    fn fill<T: Clone>(slot: &mut Option<T>, value: &Option<T>) {
        if slot.is_none() {
            slot.clone_from(value);
        }
    }
    fill(&mut out.plan_first_default, &stages.plan.first);
    fill(&mut out.plan_auto_approve, &stages.plan.ask.map(|ask| !ask));
    if out.default_agent.is_none() {
        if let Some((agent, acp)) = agent_of(&stages.build.agent) {
            out.default_agent = Some(agent);
            out.default_acp_agent = acp;
        }
    }
    fill(&mut out.task_worktrees, &stages.build.worktrees);
    fill(
        &mut out.max_parallel,
        &stages.build.parallel.map(|n| n.clamp(1, 8)),
    );
    fill(&mut out.auto_run_tasks, &stages.build.auto_run);
    fill(&mut out.review_auto, &stages.review.on);
    if out.review_agent.is_none() {
        if let Some((agent, acp)) = agent_of(&stages.review.agent) {
            out.review_agent = Some(agent);
            out.review_acp_agent = acp;
        }
    }
    fill(&mut out.qa_auto, &stages.qa.on);
    if out.qa_agent.is_none() {
        if let Some((agent, acp)) = agent_of(&stages.qa.agent) {
            out.qa_agent = Some(agent);
            out.qa_acp_agent = acp;
        }
    }
    fill(&mut out.qa_timeout, &stages.qa.timeout);
    let mode = stages
        .publish
        .mode
        .clone()
        .filter(|mode| crate::model::PublishMode::parse(mode).is_some());
    if out
        .task_mode
        .as_deref()
        .is_none_or(|mode| mode.trim().is_empty())
    {
        out.task_mode = mode;
    }
    fill(&mut out.convoy_publishes, &stages.publish.by_convoy);
    fill(&mut out.docs_auto, &stages.docs.on);
}

/// What reading the file found: nothing, its values, or why it is unusable.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum Found {
    Missing,
    Read { file: Box<ProjectFile> },
    Broken { error: String },
}

type Stamp = (Option<SystemTime>, u64);

/// Read files, by path, with the stamp they had: the file is read again
/// only when it changes.
static CACHE: Mutex<Option<HashMap<PathBuf, (Stamp, Found)>>> = Mutex::new(None);

fn stamp(path: &Path) -> Option<Stamp> {
    let meta = std::fs::metadata(path).ok()?;
    Some((meta.modified().ok(), meta.len()))
}

/// Parses the file's text.
pub fn parse(text: &str) -> std::result::Result<ProjectFile, String> {
    serde_json::from_str(text).map_err(|error| error.to_string())
}

/// The file at the top of `folder`.
pub fn read(folder: &Path) -> Found {
    let path = folder.join(NAME);
    let Some(now) = stamp(&path) else {
        return Found::Missing;
    };
    let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    let cache = cache.get_or_insert_with(HashMap::new);
    if let Some((seen, found)) = cache.get(&path) {
        if *seen == now {
            return found.clone();
        }
    }
    let found = match std::fs::read_to_string(&path) {
        // A file bigger than any settings file could be is not read.
        Ok(text) if text.len() > 256 * 1024 => Found::Broken {
            error: "The file is too large.".into(),
        },
        Ok(text) => match parse(&text) {
            Ok(file) => Found::Read {
                file: Box::new(file),
            },
            Err(error) => Found::Broken { error },
        },
        Err(error) => Found::Broken {
            error: error.to_string(),
        },
    };
    cache.insert(path, (now, found.clone()));
    found
}

/// The file's values, or none when it is missing or broken.
pub fn values(folder: &Path) -> Option<ProjectFile> {
    match read(folder) {
        Found::Read { file } => Some(*file),
        _ => None,
    }
}

fn blank(value: &Option<String>) -> bool {
    value.as_deref().is_none_or(|text| text.trim().is_empty())
}

/// The project as Convoy uses it: its own settings, with the gaps filled
/// from `convoy.json`. Shared paths add up; everything else fills only what
/// is unset.
pub fn effective(project: &Project) -> Project {
    let Some(file) = values(&project.path) else {
        return project.clone();
    };
    overlay(project, &file)
}

/// [`effective`] with the file already read.
pub fn overlay(project: &Project, file: &ProjectFile) -> Project {
    let mut out = project.clone();
    if blank(&out.setup_command) {
        out.setup_command = file
            .setup
            .as_ref()
            .map(Commands::text)
            .filter(|text| !text.is_empty());
    }
    if blank(&out.test_commands) {
        out.test_commands = file
            .test
            .as_ref()
            .map(Commands::text)
            .filter(|text| !text.is_empty());
    }
    if blank(&out.base_ref) {
        out.base_ref = file.base.clone().filter(|text| !text.trim().is_empty());
    }
    if blank(&out.branch_prefix) {
        out.branch_prefix = file
            .branch_prefix
            .clone()
            .filter(|text| !text.trim().is_empty());
    }
    if out.max_fix_rounds.is_none() {
        out.max_fix_rounds = file.max_fix_rounds;
    }
    overlay_pipeline(&mut out, &file.pipeline);
    if out.budget_task.is_none() {
        out.budget_task = file.budget.task.filter(|limit| *limit > 0.0);
    }
    if out.budget_day.is_none() {
        out.budget_day = file.budget.day.filter(|limit| *limit > 0.0);
    }
    if !file.shared.is_empty() {
        let mut lines: Vec<String> = out
            .shared_paths
            .as_deref()
            .unwrap_or_default()
            .lines()
            .map(str::to_string)
            .collect();
        for path in &file.shared {
            if !lines.iter().any(|line| line.trim() == path.trim()) {
                lines.push(path.clone());
            }
        }
        out.shared_paths = Some(lines.join("\n"));
    }
    if !file.roles.is_empty() {
        let mut roles = out.role_instructions.clone().unwrap_or_default();
        for (role, text) in &file.roles {
            let unset = roles.get(role).is_none_or(|own| own.trim().is_empty());
            // A review template set in Convoy counts as the project's own
            // review instructions.
            let templated = *role == Role::Review && !blank(&out.review_template);
            if unset && !templated && !text.trim().is_empty() {
                roles.insert(*role, text.clone());
            }
        }
        out.role_instructions = Some(roles);
    }
    out
}

/// The run command, from the file only: Convoy has no setting of its own
/// for it.
pub fn run_command(folder: &Path) -> Option<String> {
    values(folder)?.run.filter(|text| !text.trim().is_empty())
}

/// The cleanup command, run in a worktree before Convoy removes it.
pub fn cleanup_command(folder: &Path) -> Option<String> {
    values(folder)?
        .cleanup
        .map(|commands| commands.text())
        .filter(|text| !text.is_empty())
}

/// Writes a starting file into `folder` from the project's current
/// settings, for the team to commit. Refuses to replace one.
pub fn write_starter(project: &Project) -> Result<PathBuf> {
    let path = project.path.join(NAME);
    crate::ensure!(!path.exists(), "This repository already has a convoy.json.");
    let lines = |text: &Option<String>| -> Option<Commands> {
        let list: Vec<String> = text
            .as_deref()
            .unwrap_or_default()
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(str::to_string)
            .collect();
        match list.len() {
            0 => None,
            1 => Some(Commands::One(list[0].clone())),
            _ => Some(Commands::Many(list)),
        }
    };
    let file = ProjectFile {
        schema: Some(
            "https://raw.githubusercontent.com/iftech-team/convoy/main/docs/convoy.schema.json"
                .into(),
        ),
        setup: lines(&project.setup_command),
        run: None,
        test: lines(&project.test_commands),
        cleanup: None,
        shared: project
            .shared_paths
            .as_deref()
            .unwrap_or_default()
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(str::to_string)
            .collect(),
        base: project.base_ref.clone(),
        branch_prefix: project.branch_prefix.clone(),
        max_fix_rounds: project.max_fix_rounds,
        budget: Budget {
            task: project.budget_task,
            day: project.budget_day,
        },
        pipeline: {
            let key = |agent: Option<crate::model::Agent>, acp: &Option<String>| {
                agent.map(|agent| match (agent, acp) {
                    (crate::model::Agent::Acp, Some(id)) => format!("acp:{id}"),
                    (agent, _) => agent.as_str().to_string(),
                })
            };
            Pipeline {
                plan: PlanStage {
                    first: project.plan_first_default,
                    ask: project.plan_auto_approve.map(|auto| !auto),
                },
                build: BuildStage {
                    agent: key(project.default_agent, &project.default_acp_agent),
                    worktrees: project.task_worktrees,
                    parallel: project.max_parallel,
                    auto_run: project.auto_run_tasks,
                },
                review: AgentStage {
                    on: project.review_auto,
                    agent: key(project.review_agent, &project.review_acp_agent),
                },
                qa: QaStage {
                    on: project.qa_auto,
                    agent: key(project.qa_agent, &project.qa_acp_agent),
                    timeout: project.qa_timeout,
                },
                publish: PublishStage {
                    mode: project.task_mode.clone(),
                    by_convoy: project.convoy_publishes,
                },
                docs: DocsStage {
                    on: project.docs_auto,
                },
            }
        },
        roles: project.role_instructions.clone().unwrap_or_default(),
    };
    let text = serde_json::to_string_pretty(&file)
        .map_err(|error| crate::ConvoyError::message(error.to_string()))?;
    std::fs::write(&path, format!("{text}\n"))?;
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project(path: &Path) -> Project {
        serde_json::from_value(serde_json::json!({
            "id": "p", "title": "P", "path": path,
        }))
        .unwrap()
    }

    #[test]
    fn fills_gaps_and_never_overrides() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join(NAME),
            r#"{"setup": ["npm ci", " ", "npm run build"], "test": "npm test", "shared": [".env", "keys/a.pem"],
               "base": "origin/develop", "branchPrefix": "feat", "maxFixRounds": 3,
               "roles": {"review": "Check indexes.", "build": "Small commits."}, "run": "npm run dev -- --port $CONVOY_PORT"}"#,
        )
        .unwrap();
        let mut own = project(dir.path());
        own.test_commands = Some("make test".into());
        own.shared_paths = Some(".env".into());
        own.role_instructions = Some(BTreeMap::from([(Role::Build, "Mine.".to_string())]));
        let used = effective(&own);
        assert_eq!(used.setup_command.as_deref(), Some("npm ci\nnpm run build"));
        assert_eq!(used.test_commands.as_deref(), Some("make test"));
        assert_eq!(used.shared_paths.as_deref(), Some(".env\nkeys/a.pem"));
        assert_eq!(used.base_ref.as_deref(), Some("origin/develop"));
        assert_eq!(used.branch_prefix.as_deref(), Some("feat"));
        assert_eq!(used.max_fix_rounds, Some(3));
        let roles = used.role_instructions.unwrap();
        assert_eq!(roles[&Role::Build], "Mine.");
        assert_eq!(roles[&Role::Review], "Check indexes.");
        assert_eq!(
            run_command(dir.path()).as_deref(),
            Some("npm run dev -- --port $CONVOY_PORT")
        );
    }

    #[test]
    fn the_pipeline_fills_the_stages_left_unset() {
        let file = parse(
            r#"{"pipeline": {
                "plan": {"first": true, "ask": true},
                "build": {"agent": "codex", "worktrees": true, "parallel": 20},
                "review": {"on": true, "agent": "claude"},
                "qa": {"on": false},
                "publish": {"mode": "pr", "byConvoy": true},
                "docs": {"on": true}
            }}"#,
        )
        .unwrap();
        let dir = tempfile::tempdir().unwrap();
        let mut own = project(dir.path());
        own.review_agent = Some(crate::model::Agent::Codex);
        let used = overlay(&own, &file);
        assert_eq!(used.plan_first_default, Some(true));
        assert_eq!(used.plan_auto_approve, Some(false));
        assert_eq!(used.default_agent, Some(crate::model::Agent::Codex));
        assert_eq!(used.max_parallel, Some(8));
        assert_eq!(used.review_auto, Some(true));
        assert_eq!(
            used.review_agent,
            Some(crate::model::Agent::Codex),
            "the person's choice wins"
        );
        assert_eq!(used.qa_auto, Some(false));
        assert_eq!(used.task_mode.as_deref(), Some("pr"));
        assert_eq!(used.convoy_publishes, Some(true));
        assert_eq!(used.docs_auto, Some(true));
        assert_eq!(
            used.docs_dir, None,
            "a folder outside the repository is ignored"
        );
        assert!(parse(r#"{"pipeline": {"review": {"model": "x"}}}"#).is_err());
    }

    #[test]
    fn a_broken_file_is_reported_and_ignored() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(NAME), r#"{"setup": "x", "typo": 1}"#).unwrap();
        assert!(matches!(read(dir.path()), Found::Broken { error } if error.contains("typo")));
        let own = project(dir.path());
        assert_eq!(effective(&own).setup_command, None);
        // Fixed, it is read again.
        std::fs::write(dir.path().join(NAME), r#"{"setup": "make"}"#).unwrap();
        assert_eq!(effective(&own).setup_command.as_deref(), Some("make"));
    }

    #[test]
    fn a_review_template_counts_as_the_projects_own() {
        let dir = tempfile::tempdir().unwrap();
        let mut own = project(dir.path());
        own.review_template = Some("Template.".into());
        let file = parse(r#"{"roles": {"review": "From the file."}}"#).unwrap();
        let used = overlay(&own, &file);
        assert!(!used
            .role_instructions
            .unwrap_or_default()
            .contains_key(&Role::Review));
    }

    #[test]
    fn writes_a_starter_once() {
        let dir = tempfile::tempdir().unwrap();
        let mut own = project(dir.path());
        own.setup_command = Some("composer install\nphp artisan key:generate".into());
        own.test_commands = Some("vendor/bin/phpunit".into());
        let path = write_starter(&own).unwrap();
        let file = parse(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(
            file.setup,
            Some(Commands::Many(vec![
                "composer install".into(),
                "php artisan key:generate".into()
            ]))
        );
        assert_eq!(file.test, Some(Commands::One("vendor/bin/phpunit".into())));
        assert!(write_starter(&own).is_err());
    }
}
