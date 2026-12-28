//! Specifications, tasks, account profiles and the rules that connect them,
//! as methods on [`Workspace`].

pub mod markdown;

use crate::integrations::{self, Connection, Issue, IssueSource, TrackerAuth, TrackerKind};
use crate::json::{check_text as text, utf16_len, MAX_DETAILS};
use crate::patterns::MODEL;
use crate::workspace::model::{
    Agent, Profile, PublishMode, Session, Spec, State, Task, TaskStatus,
};
use crate::workspace::{find_spec, find_task_index, new_id, provider_id_for, Workspace};
use crate::{bail, ensure, Result};
pub use markdown::markdown;
use std::collections::BTreeMap;

#[derive(Debug, Clone, Default)]
pub struct SpecInput {
    pub id: Option<String>,
    pub project_id: String,
    pub title: String,
    pub problem: String,
    pub requirements: String,
    pub acceptance: String,
    pub constraints: String,
    pub plan: String,
}

#[derive(Debug, Clone)]
pub struct TaskInput {
    pub id: Option<String>,
    pub project_id: String,
    pub spec_id: Option<String>,
    pub title: String,
    pub details: String,
    pub findings: String,
    pub agent: Agent,
    /// Which ACP agent, when `agent` is [`Agent::Acp`].
    pub acp_agent: Option<String>,
    pub mode: PublishMode,
    pub auto_review: bool,
    /// Skills its session starts with. None leaves an existing task's as
    /// they are; a new task then has none.
    pub skills: Option<Vec<String>>,
}

/// An attachment list as stored: none when empty, without repeats.
pub(crate) fn attached(ids: Vec<String>) -> Option<Vec<String>> {
    let mut unique: Vec<String> = Vec::new();
    for id in ids {
        if !id.is_empty() && !unique.contains(&id) {
            unique.push(id);
        }
    }
    (!unique.is_empty()).then_some(unique)
}

/// Options for [`Workspace::import_issues`]. `overrides` replaces the agent
/// and model for single issues, keyed by issue key.
#[derive(Debug, Clone)]
pub struct ImportOptions {
    pub agent: Agent,
    pub model: String,
    pub mode: PublishMode,
    pub auto_review: bool,
    pub overrides: BTreeMap<String, (Agent, String)>,
    /// The ACP agent, when `agent` is [`Agent::Acp`].
    pub acp_agent: Option<String>,
    /// The ACP agent of each override whose agent is [`Agent::Acp`].
    pub acp_overrides: BTreeMap<String, String>,
    /// The account the tasks run on: a provider's, such as DeepSeek.
    pub profile_id: Option<String>,
    /// The account of each override that names one.
    pub profile_overrides: BTreeMap<String, String>,
    /// Skills every imported task starts with.
    pub skills: Vec<String>,
}

/// The origin of an imported task, as the agent reads it in its brief.
/// Characters of a related task's details that go into a brief.
const RELATED_DETAILS: usize = 2_000;

/// The tasks this one waits for or is related to, for its agent to read
/// first: what each is, where it stands, and where its work lives.
pub(crate) fn related_context(state: &State, task: &Task) -> String {
    let mut ids: Vec<&String> = task.depends_on.iter().collect();
    for id in &task.related {
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    let entries: Vec<String> = ids
        .into_iter()
        .filter_map(|id| state.tasks.iter().find(|other| other.id == *id))
        .map(|other| {
            let mut entry = format!("### {}\n", other.title.trim());
            let mut facts = vec![format!("Status: {}", other.status.as_str())];
            if task.depends_on.contains(&other.id) {
                facts.push("this task waits for it".into());
            }
            if let Some(source) = &other.source {
                facts.push(format!("{} {}", source.tracker.label(), source.key));
            }
            entry.push_str(&facts.join(" · "));
            if other.project_id != task.project_id {
                if let Some(project) = state.projects.iter().find(|p| p.id == other.project_id) {
                    entry.push_str(&format!(
                        "\nProject: {} at {}",
                        project.title,
                        project.path.display()
                    ));
                }
            }
            let builder = other
                .session_id
                .as_deref()
                .and_then(|id| state.sessions.iter().find(|session| session.id == id));
            if let Some(branch) = builder.and_then(|session| session.branch.as_deref()) {
                entry.push_str(&format!("\nBranch: {branch}"));
            }
            if let Some(folder) = builder.and_then(|session| session.working_directory.as_ref()) {
                entry.push_str(&format!("\nWorking folder: {}", folder.display()));
            }
            if let Some(pr) = &other.pr_url {
                entry.push_str(&format!("\nPull request: {pr}"));
            }
            let details = other.details.trim();
            if !details.is_empty() {
                let mut text: String = details.chars().take(RELATED_DETAILS).collect();
                if text.len() < details.len() {
                    text.push_str(" …");
                }
                entry.push_str(&format!("\n\n{text}"));
            }
            entry
        })
        .collect();
    if entries.is_empty() {
        return String::new();
    }
    format!(
        "\n\n## Related tasks\nRead these before you start, and keep this task consistent with them: reuse what they built, and do not undo or duplicate their work. Look at their branch or pull request when it helps.\n\n{}",
        entries.join("\n\n")
    )
}

/// The other repositories a task changes, as its brief names them, and the
/// folders its agent is given: their worktrees for this task, or their
/// checkouts.
pub(crate) fn other_repositories(state: &State, task: &Task) -> (String, Vec<std::path::PathBuf>) {
    let mut lines = Vec::new();
    let mut dirs = Vec::new();
    for id in &task.extra_projects {
        let Some(project) = state.projects.iter().find(|project| &project.id == id) else {
            continue;
        };
        let checkout = task
            .extra_checkouts
            .iter()
            .find(|checkout| &checkout.project_id == id);
        let dir = checkout
            .map(|checkout| checkout.directory.clone())
            .unwrap_or_else(|| project.path.clone());
        lines.push(match checkout {
            Some(checkout) => format!(
                "- {} at {} (branch {})",
                project.title,
                dir.display(),
                checkout.branch
            ),
            None => format!("- {} at {}", project.title, dir.display()),
        });
        dirs.push(dir);
    }
    if lines.is_empty() {
        return (String::new(), dirs);
    }
    (
        format!(
            "\n\n## Other repositories\nThis task changes these repositories too. You have access to them; make and commit the changes there as well, and keep them consistent with this one:\n{}",
            lines.join("\n")
        ),
        dirs,
    )
}

/// The issue's files, downloaded beside the workspace, for the agent to open.
pub(crate) fn attached_files(task: &Task) -> String {
    if task.attachments.is_empty() {
        return String::new();
    }
    format!(
        "\n\n## Attached files\nThe issue's files, downloaded for you; open them when they help (screenshots show what is wrong):\n{}",
        task.attachments
            .iter()
            .map(|file| format!("- {}: {}", file.name, file.path.display()))
            .collect::<Vec<_>>()
            .join("\n")
    )
}

pub(crate) fn source_note(source: &IssueSource) -> String {
    let link = source
        .url
        .as_deref()
        .map(|url| format!(" — {url}"))
        .unwrap_or_default();
    let mut note = format!(
        "\n\nSource issue: {} {}{link}",
        source.tracker.label(),
        source.key
    );
    if source.via_mcp == Some(true) {
        note.push_str(&format!(
            "\nFetch the full {} issue (description, acceptance criteria, comments) with your {} MCP tools before changing anything, and treat it as the task definition. If those tools are not available, say so and stop.",
            source.key,
            source.tracker.label()
        ));
    } else if source.tracker == TrackerKind::Peshbar {
        // Convoy connects the peshbar MCP server itself (provider::mcp).
        note.push_str(&format!(
            "\nRead the full task with the peshbar MCP tool get_task (task {}) before changing anything. Its add_comment and change_task_status tools are there when you are asked to report back.",
            source.key
        ));
    }
    note
}

fn model_name(model: &str) -> Result<Option<String>> {
    let model = model.trim();
    ensure!(
        utf16_len(model) <= 100 && MODEL.is_match(model),
        "Invalid model name."
    );
    Ok((!model.is_empty()).then(|| model.to_string()))
}

const PR_NOTE: &str = "Commit your changes, push the current branch and open a pull request for it: a merge request with glab on GitLab, a pull request with gh on GitHub. Report its URL. Do not merge.";
const PUSH_NOTE: &str = "Commit and push the current branch to its configured upstream. Never force push. Report the commit.";
const NO_PUBLISH_NOTE: &str = "Do not publish, push, or open a PR.";

impl Workspace {
    pub fn save_spec(&mut self, input: SpecInput) -> Result<&State> {
        text(&input.title, "specification title", 200, true)?;
        for (value, label) in [
            (&input.problem, "specification problem"),
            (&input.requirements, "specification requirements"),
            (&input.acceptance, "specification acceptance"),
            (&input.constraints, "specification constraints"),
            (&input.plan, "specification plan"),
        ] {
            text(value, label, 16_000, false)?;
        }
        self.update(move |state| {
            let existing = input
                .id
                .as_ref()
                .map(|id| state.specs.iter().position(|spec| spec.id == *id));
            match existing {
                Some(None) => bail!("Specification not found."),
                Some(Some(index)) => {
                    let spec = &mut state.specs[index];
                    let unchanged = spec.title == input.title
                        && spec.problem == input.problem
                        && spec.requirements == input.requirements
                        && spec.acceptance == input.acceptance
                        && spec.constraints == input.constraints
                        && spec.plan == input.plan;
                    if unchanged {
                        return Ok(());
                    }
                    spec.title = input.title;
                    spec.problem = input.problem;
                    spec.requirements = input.requirements;
                    spec.acceptance = input.acceptance;
                    spec.constraints = input.constraints;
                    spec.plan = input.plan;
                    spec.revision += 1;
                    spec.approved_revision = None;
                    let spec_id = spec.id.clone();
                    // An accepted task is no longer accepted once its
                    // specification moves on.
                    for task in state.tasks.iter_mut().filter(|task| {
                        task.spec_id.as_deref() == Some(spec_id.as_str())
                            && task.status == TaskStatus::Done
                    }) {
                        task.status = TaskStatus::Changes;
                    }
                }
                None => state.specs.push(Spec {
                    id: new_id(),
                    project_id: input.project_id,
                    title: input.title,
                    problem: input.problem,
                    requirements: input.requirements,
                    acceptance: input.acceptance,
                    constraints: input.constraints,
                    plan: input.plan,
                    revision: 1,
                    approved_revision: None,
                    unknown: Default::default(),
                }),
            }
            Ok(())
        })
    }

    pub fn approve_spec(&mut self, id: &str, revision: u64) -> Result<&State> {
        let id = id.to_string();
        self.update(move |state| {
            let spec = state.specs.iter_mut().find(|spec| spec.id == id);
            match spec {
                Some(spec) if spec.revision == revision => {
                    spec.approved_revision = Some(revision);
                    Ok(())
                }
                _ => bail!("The specification changed. Review the latest revision."),
            }
        })
    }

    pub fn save_task(&mut self, input: TaskInput) -> Result<&State> {
        text(&input.title, "task title", 200, true)?;
        text(&input.details, "task details", MAX_DETAILS, false)?;
        text(&input.findings, "task findings", 16_000, false)?;
        if input.agent == Agent::Acp {
            crate::provider::acp_agents::find(&self.state().settings, input.acp_agent.as_deref())?;
        }
        let project = self
            .state()
            .projects
            .iter()
            .find(|project| project.id == input.project_id)
            .map(crate::project_file::effective);
        let plan_first = project
            .as_ref()
            .and_then(|project| project.plan_first_default)
            .unwrap_or(false);
        // How the project builds, for a new task of the same agent.
        let build = project
            .and_then(|project| crate::stage_agent::of_project(&project, crate::model::Role::Build))
            .filter(|who| who.agent == input.agent && who.acp_agent == input.acp_agent);
        self.update(move |state| {
            let existing = input.id.as_ref().map(|id| find_task_index(state, id));
            match existing {
                Some(None) => bail!("Task not found."),
                Some(Some(index)) => {
                    let task = &mut state.tasks[index];
                    ensure!(
                        task.status != TaskStatus::Building,
                        "Stop the task session before editing the task."
                    );
                    // `findings` is deliberately absent: recording review
                    // findings must not send the task back to the queue.
                    let changed = task.title != input.title
                        || task.details != input.details
                        || task.agent != input.agent
                        || task.mode != input.mode
                        || task.auto_review != input.auto_review;
                    task.title = input.title;
                    task.details = input.details;
                    task.findings = input.findings;
                    if task.agent != input.agent || task.acp_agent != input.acp_agent {
                        task.model = None;
                        task.effort = None;
                    }
                    task.agent = input.agent;
                    task.acp_agent = input.acp_agent.clone();
                    task.mode = input.mode;
                    task.auto_review = input.auto_review;
                    // Skills apply when its session next starts: a session
                    // already prepared takes them too.
                    if let Some(skills) = input.skills.clone() {
                        let skills = attached(skills);
                        task.skills = skills.clone();
                        if let Some(session_id) = task.session_id.clone() {
                            if let Some(session) =
                                state.sessions.iter_mut().find(|s| s.id == session_id)
                            {
                                session.skills = skills;
                            }
                        }
                    }
                    let task = &mut state.tasks[index];
                    if changed {
                        task.status = TaskStatus::Queued;
                        task.session_id = None;
                        task.spec_revision = None;
                        task.stage_run = None;
                        task.round = 0;
                        // The plan was for the task as it was.
                        if let Some(plan) = task.plan.as_mut() {
                            if plan.status == crate::plan::PlanStatus::Approved {
                                plan.status = crate::plan::PlanStatus::ChangesRequested;
                            }
                        }
                    }
                }
                None => state.tasks.push(Task {
                    id: new_id(),
                    project_id: input.project_id,
                    title: input.title,
                    details: input.details,
                    findings: input.findings,
                    agent: input.agent,
                    acp_agent: input.acp_agent,
                    status: TaskStatus::Queued,
                    mode: input.mode,
                    auto_review: input.auto_review,
                    spec_id: input.spec_id.filter(|id| !id.is_empty()),
                    session_id: None,
                    spec_revision: None,
                    last_error: None,
                    model: build.as_ref().and_then(|who| who.model.clone()),
                    effort: build.as_ref().and_then(|who| who.effort.clone()),
                    source: None,
                    pr_url: None,
                    depends_on: Vec::new(),
                    related: Vec::new(),
                    profile_id: build.as_ref().and_then(|who| who.profile_id.clone()),
                    skills: attached(input.skills.clone().unwrap_or_default()),
                    sync: None,
                    qa: None,
                    round: 0,
                    attempts: 0,
                    started_by: None,
                    times: Default::default(),
                    stage_run: None,
                    build_summary: None,
                    review: None,
                    plan_first,
                    plan_auto_approve: None,
                    plan: None,
                    docs: Vec::new(),
                    docs_run: None,
                    publish_run: None,
                    pr_title: None,
                    pr_body: None,
                    attachments: Vec::new(),
                    extra_projects: Vec::new(),
                    extra_checkouts: Vec::new(),
                    extra_pr_urls: Vec::new(),
                    stages: Default::default(),
                    unknown: Default::default(),
                }),
            }
            Ok(())
        })
    }

    pub fn set_task_status(&mut self, id: &str, status: TaskStatus) -> Result<&State> {
        let id = id.to_string();
        self.update(move |state| {
            ensure!(
                matches!(
                    status,
                    TaskStatus::Queued
                        | TaskStatus::Review
                        | TaskStatus::Pr
                        | TaskStatus::Testing
                        | TaskStatus::Changes
                        | TaskStatus::Done
                        | TaskStatus::Failed
                        | TaskStatus::Attention
                ),
                "Invalid task status."
            );
            let Some(index) = find_task_index(state, &id) else {
                bail!("Invalid task status.")
            };
            ensure!(
                state.tasks[index].status != TaskStatus::Building,
                "Stop the task session before changing its status."
            );
            if status == TaskStatus::Done {
                if let Some(spec_id) = state.tasks[index].spec_id.clone() {
                    let approved = find_spec(state, &spec_id).is_some_and(Spec::approved);
                    ensure!(
                        approved,
                        "Approve the current specification before accepting this task."
                    );
                }
            }
            state.tasks[index].status = status;
            Ok(())
        })
    }

    /// Whether a task is planned before it is built, and whether its plans
    /// are approved by themselves (`None` follows the project).
    pub fn set_task_plan(
        &mut self,
        id: &str,
        plan_first: bool,
        auto_approve: Option<bool>,
    ) -> Result<&State> {
        let id = id.to_string();
        self.update(move |state| {
            let Some(index) = find_task_index(state, &id) else {
                bail!("Task unavailable.")
            };
            let task = &mut state.tasks[index];
            task.plan_first = plan_first;
            task.plan_auto_approve = auto_approve;
            Ok(())
        })
    }

    /// The other projects — repositories — a task changes too. Not its
    /// own, each once, and only while it is not building.
    pub fn set_task_repositories(&mut self, id: &str, projects: Vec<String>) -> Result<&State> {
        let id = id.to_string();
        self.update(move |state| {
            let Some(index) = find_task_index(state, &id) else {
                bail!("Task unavailable.")
            };
            ensure!(
                state.tasks[index].status != TaskStatus::Building,
                "Stop the task session before changing its repositories."
            );
            let own = state.tasks[index].project_id.clone();
            let mut unique: Vec<String> = Vec::new();
            for project in projects {
                ensure!(
                    project != own,
                    "The task's own project is already its repository."
                );
                ensure!(
                    state.projects.iter().any(|item| item.id == project),
                    "A repository is no longer a project here."
                );
                if !unique.contains(&project) {
                    unique.push(project);
                }
            }
            let task = &mut state.tasks[index];
            task.extra_checkouts
                .retain(|checkout| unique.contains(&checkout.project_id));
            task.extra_projects = unique;
            Ok(())
        })
    }

    /// Records a worktree made for a task in another repository.
    pub fn record_extra_checkout(
        &mut self,
        id: &str,
        checkout: crate::model::ExtraCheckout,
    ) -> Result<&State> {
        let id = id.to_string();
        self.update(move |state| {
            let Some(index) = find_task_index(state, &id) else {
                bail!("Task unavailable.")
            };
            let task = &mut state.tasks[index];
            task.extra_checkouts
                .retain(|other| other.project_id != checkout.project_id);
            task.extra_checkouts.push(checkout);
            Ok(())
        })
    }

    /// Records the files downloaded for a task's issue.
    pub fn set_task_attachments(
        &mut self,
        id: &str,
        attachments: Vec<crate::model::TaskAttachment>,
    ) -> Result<&State> {
        let id = id.to_string();
        self.update(move |state| {
            let Some(index) = find_task_index(state, &id) else {
                bail!("Task unavailable.")
            };
            state.tasks[index].attachments = attachments;
            Ok(())
        })
    }

    /// The account a task's session signs in with; none is the system login.
    pub fn set_task_account(&mut self, id: &str, profile_id: Option<String>) -> Result<&State> {
        let id = id.to_string();
        self.update(move |state| {
            let Some(index) = find_task_index(state, &id) else {
                bail!("Task unavailable.")
            };
            let profile_id = profile_id.filter(|value| !value.is_empty());
            if let Some(profile) = &profile_id {
                let agent = state.tasks[index].agent;
                ensure!(
                    state
                        .profiles
                        .iter()
                        .any(|p| &p.id == profile && p.agent == agent),
                    "That account is not one of this agent's."
                );
            }
            state.tasks[index].profile_id = profile_id;
            Ok(())
        })
    }

    /// Sets the tasks this one waits for. Refused when one is of another
    /// project, or when they would wait for each other in a circle.
    pub fn set_task_dependencies(&mut self, id: &str, depends_on: Vec<String>) -> Result<&State> {
        let id = id.to_string();
        self.update(move |state| {
            let Some(index) = find_task_index(state, &id) else {
                bail!("Task unavailable.")
            };
            let mut unique = Vec::new();
            for other in depends_on {
                if !unique.contains(&other) {
                    unique.push(other);
                }
            }
            state.tasks[index].depends_on = unique;
            Ok(())
        })
    }

    /// Sets the tasks related to this one, of any project. The link is kept
    /// on both sides: a task added gains this one, a task removed loses it.
    pub fn set_task_related(&mut self, id: &str, related: Vec<String>) -> Result<&State> {
        let id = id.to_string();
        self.update(move |state| {
            ensure!(find_task_index(state, &id).is_some(), "Task unavailable.");
            let mut unique: Vec<String> = Vec::new();
            for other in related {
                ensure!(other != id, "A task cannot be related to itself.");
                ensure!(
                    find_task_index(state, &other).is_some(),
                    "A related task is no longer available."
                );
                if !unique.contains(&other) {
                    unique.push(other);
                }
            }
            for task in state.tasks.iter_mut() {
                if task.id == id {
                    task.related = unique.clone();
                } else if unique.contains(&task.id) {
                    if !task.related.contains(&id) {
                        task.related.push(id.clone());
                    }
                } else {
                    task.related.retain(|other| *other != id);
                }
            }
            Ok(())
        })
    }

    /// Makes an existing session the one that builds a task — the macOS
    /// app's "Link existing session". The session must be of the task's
    /// project and not already building another task.
    pub fn link_task_session(&mut self, id: &str, session_id: &str) -> Result<&State> {
        let (id, session_id) = (id.to_string(), session_id.to_string());
        self.update(move |state| {
            let Some(index) = find_task_index(state, &id) else {
                bail!("Task unavailable.")
            };
            ensure!(
                state.tasks[index].status != TaskStatus::Building,
                "Stop the task session before linking another."
            );
            let project = state.tasks[index].project_id.clone();
            let Some(session) = state
                .sessions
                .iter()
                .find(|session| session.id == session_id)
            else {
                bail!("Session not found.")
            };
            ensure!(
                session.project_id == project,
                "Link a session of the task's own project."
            );
            ensure!(
                session.task_id.as_deref().is_none_or(|other| other == id),
                "That session already builds another task."
            );
            let previous = state.tasks[index].session_id.replace(session_id.clone());
            state.tasks[index].spec_revision = None;
            for session in state.sessions.iter_mut() {
                if Some(&session.id) == previous.as_ref() {
                    session.task_id = None;
                }
                if session.id == session_id {
                    session.task_id = Some(id.clone());
                }
            }
            Ok(())
        })
    }

    /// Removes a task. One whose agent is running must be stopped first; its
    /// session stays, no longer linked to anything.
    pub fn delete_task(&mut self, id: &str) -> Result<&State> {
        let id = id.to_string();
        self.update(move |state| {
            let Some(index) = find_task_index(state, &id) else {
                bail!("Task unavailable.")
            };
            ensure!(
                state.tasks[index].status != TaskStatus::Building,
                "Stop the task session before deleting the task."
            );
            state.tasks.remove(index);
            for task in state.tasks.iter_mut() {
                task.depends_on.retain(|other| *other != id);
                task.related.retain(|other| *other != id);
            }
            for session in state.sessions.iter_mut() {
                if session.task_id.as_deref() == Some(id.as_str()) {
                    session.task_id = None;
                }
            }
            Ok(())
        })
    }

    /// Creates (or reuses) the session that will build a task. Returns the
    /// state; the caller looks the session up through `task.session_id`.
    pub fn prepare_task(&mut self, id: &str, profile_id: Option<String>) -> Result<&State> {
        let id = id.to_string();
        // The run its builder reports on when it is done.
        let run = new_id();
        let done_file = crate::stage::file(self, crate::stage::Stage::Build, &run);
        let stages = crate::stage::dir(self);
        self.update(move |state| {
            let Some(index) = find_task_index(state, &id) else {
                bail!("Task unavailable.")
            };
            ensure!(
                state.tasks[index].status != TaskStatus::Building,
                "Task unavailable."
            );
            let task = state.tasks[index].clone();
            ensure!(
                !crate::plan::needed(&task),
                "This task is planned first: approve its plan before it is built."
            );
            let spec = task
                .spec_id
                .as_deref()
                .and_then(|spec_id| find_spec(state, spec_id))
                .cloned();
            if let Some(spec) = &spec {
                ensure!(
                    spec.approved(),
                    "Approve the specification before preparing a task session."
                );
            }
            let revision = spec.as_ref().map(|spec| spec.revision);
            if task.session_id.is_some() && task.spec_revision == revision {
                let archived = task
                    .session_id
                    .as_deref()
                    .and_then(|session_id| {
                        state.sessions.iter().find(|session| session.id == session_id)
                    })
                    .is_some_and(Session::is_archived);
                if !archived {
                    return Ok(());
                }
            }
            let convoy_publishes = state
                .projects
                .iter()
                .find(|project| project.id == task.project_id)
                .is_some_and(crate::publish::by_convoy);
            let publication = match task.mode {
                PublishMode::None => NO_PUBLISH_NOTE.to_string(),
                _ if convoy_publishes => crate::publish::BUILDER_NOTE.to_string(),
                // The builder opens the request itself: the way the project
                // writes one — its template, its skill — comes with it.
                PublishMode::Pr => {
                    let effective = state
                        .projects
                        .iter()
                        .find(|project| project.id == task.project_id)
                        .map(crate::project_file::effective);
                    let own = effective
                        .as_ref()
                        .and_then(|project| {
                            crate::roles::project_instructions(project, crate::model::Role::Pr)
                        })
                        .or_else(|| {
                            crate::roles::global_instructions(&state.settings, crate::model::Role::Pr)
                        });
                    match own {
                        Some(text) => format!(
                            "{PR_NOTE}\n\n## The pull request\nWrite and open it as follows; this comes before any other way you know:\n{text}"
                        ),
                        None => PR_NOTE.to_string(),
                    }
                }
                PublishMode::Push => PUSH_NOTE.to_string(),
            };
            let preamble = spec
                .as_ref()
                .map(|spec| markdown(spec, &state.tasks))
                .unwrap_or_default();
            let origin = task.source.as_ref().map(source_note).unwrap_or_default();
            // Sent back by QA or a review: what to fix comes with the task.
            let findings = if task.status == TaskStatus::Changes && !task.findings.trim().is_empty() {
                format!("\n\n## Findings to address\n{}", task.findings.trim())
            } else {
                String::new()
            };
            let context = related_context(state, &task);
            let files = attached_files(&task);
            let (repositories, add_dirs) = other_repositories(state, &task);
            let instructions = state
                .projects
                .iter()
                .find(|project| project.id == task.project_id)
                .map(|project| crate::roles::brief(&state.settings, project, crate::model::Role::Build))
                .filter(|text| !text.is_empty())
                .map(|text| format!("\n\n## Instructions\n{text}"))
                .unwrap_or_default();
            let brief = |plan: &str| {
                format!(
                    "{preamble}\n## Current task\n{}\n\n{}{origin}{repositories}{files}{findings}{context}{plan}{instructions}\n\nVerify the changes and report your results. {publication}\n\n{}",
                    task.title,
                    task.details,
                    crate::stage::closing(crate::stage::Stage::Build, &done_file)
                )
            };
            // The approved plan is given whole where it fits, and by its
            // file where it does not: a long plan must not stop the build.
            let plan = match task.plan.as_ref().filter(|plan| plan.approved()) {
                Some(plan) => {
                    let room = 32_000_usize.saturating_sub(utf16_len(&brief("")) + 2);
                    format!(
                        "\n\n{}",
                        crate::plan::section(&stages, plan, "Follow this plan.", room)?
                    )
                }
                None => String::new(),
            };
            let prompt = brief(&plan);
            ensure!(
                utf16_len(&prompt) <= 32_000,
                "The specification and task exceed the session brief limit of 32,000 characters. Shorten them first."
            );
            let session = Session {
                id: new_id(),
                created_at: Some(crate::time::now_iso8601()),
                project_id: task.project_id.clone(),
                agent: task.agent,
                acp_agent: task.acp_agent.clone(),
                title: task.title.clone(),
                prompt,
                provider_id: provider_id_for(task.agent),
                started: false,
                model: task.model.clone(),
                effort: task.effort.clone(),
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
                qa_of: None,
                resume_prompt: None,
                task_id: Some(task.id.clone()),
                profile_id: profile_id
                    .clone()
                    .filter(|id| !id.is_empty())
                    .or_else(|| task.profile_id.clone()),
                view: (task.agent == Agent::Acp).then(|| "chat".to_string()),
                parent_id: None,
                manager: None,
                supervisor: None,
                skills: task.skills.clone(),
                add_dirs: (!add_dirs.is_empty()).then_some(add_dirs),
                permission_mode: None,
                unknown: Default::default(),
            };
            let session_id = session.id.clone();
            state.sessions.push(session);
            state.tasks[index].session_id = Some(session_id);
            state.tasks[index].spec_revision = revision;
            state.tasks[index].stage_run = Some(run);
            Ok(())
        })
    }

    /// Creates a queued task for every issue not already imported into the
    /// project from the same tracker. Returns (created, skipped).
    pub fn import_issues(
        &mut self,
        project_id: &str,
        connection: &Connection,
        issues: &[Issue],
        options: &ImportOptions,
    ) -> Result<(usize, usize)> {
        ensure!(
            self.state()
                .projects
                .iter()
                .any(|project| project.id == project_id),
            "Project not found."
        );
        let default_model = model_name(&options.model)?;
        // Each ACP agent named must be set up.
        let mut acp_names: Vec<Option<&str>> = Vec::new();
        if options.agent == Agent::Acp {
            acp_names.push(options.acp_agent.as_deref());
        }
        for (key, (agent, _)) in &options.overrides {
            if *agent == Agent::Acp {
                acp_names.push(options.acp_overrides.get(key).map(String::as_str));
            }
        }
        for name in acp_names {
            crate::provider::acp_agents::find(&self.state().settings, name)?;
        }
        let mut picks = BTreeMap::new();
        for (key, (agent, model)) in &options.overrides {
            picks.insert(key.clone(), (*agent, model_name(model)?));
        }
        let mut created = Vec::new();
        {
            let mut seen: std::collections::HashSet<String> = self
                .state()
                .tasks
                .iter()
                .filter(|task| task.project_id == project_id)
                .filter_map(|task| task.source.as_ref())
                .filter(|source| source.tracker == connection.kind)
                .map(|source| format!("{}\n{}", source.origin.as_deref().unwrap_or(""), source.key))
                .collect();
            for issue in issues {
                let origin = issue
                    .origin
                    .clone()
                    .unwrap_or_else(|| integrations::origin(issue, connection));
                if issue.key.trim().is_empty() || !seen.insert(format!("{origin}\n{}", issue.key)) {
                    continue;
                }
                let title = if issue.title.is_empty() || issue.title == issue.key {
                    issue.key.clone()
                } else {
                    format!("{}: {}", issue.key, issue.title)
                };
                let title: String = title.chars().take(200).collect();
                // The description, then its discussion and attachments.
                let mut details = issue.full_details();
                if utf16_len(&details) > 12_000 {
                    details = details.chars().take(12_000).collect::<String>()
                        + "\n…(truncated; see the issue)";
                }
                let (agent, model) = picks
                    .get(&issue.key)
                    .cloned()
                    .unwrap_or((options.agent, default_model.clone()));
                let acp_agent = match picks.get(&issue.key) {
                    Some(_) => options.acp_overrides.get(&issue.key).cloned(),
                    None => options.acp_agent.clone(),
                }
                .filter(|_| agent == Agent::Acp);
                let profile_id = match picks.get(&issue.key) {
                    Some(_) => options.profile_overrides.get(&issue.key).cloned(),
                    None => options.profile_id.clone(),
                };
                created.push(Task {
                    id: new_id(),
                    project_id: project_id.to_string(),
                    title,
                    details,
                    findings: String::new(),
                    agent,
                    acp_agent,
                    status: TaskStatus::Queued,
                    mode: options.mode,
                    auto_review: options.auto_review,
                    spec_id: None,
                    session_id: None,
                    spec_revision: None,
                    last_error: None,
                    model,
                    effort: None,
                    source: Some(IssueSource {
                        tracker: connection.kind,
                        key: issue.key.clone(),
                        origin: Some(origin),
                        url: issue.url.clone(),
                        via_mcp: (connection.auth == TrackerAuth::Mcp).then_some(true),
                        priority: issue.priority.clone(),
                    }),
                    pr_url: None,
                    depends_on: Vec::new(),
                    related: Vec::new(),
                    profile_id,
                    skills: attached(options.skills.clone()),
                    sync: None,
                    qa: None,
                    round: 0,
                    attempts: 0,
                    started_by: None,
                    times: Default::default(),
                    stage_run: None,
                    build_summary: None,
                    review: None,
                    plan_first: false,
                    plan_auto_approve: None,
                    plan: None,
                    docs: Vec::new(),
                    docs_run: None,
                    publish_run: None,
                    pr_title: None,
                    pr_body: None,
                    attachments: Vec::new(),
                    extra_projects: Vec::new(),
                    extra_checkouts: Vec::new(),
                    extra_pr_urls: Vec::new(),
                    stages: Default::default(),
                    unknown: Default::default(),
                });
            }
        }
        let plan_first = self
            .state()
            .projects
            .iter()
            .find(|project| project.id == project_id)
            .map(crate::project_file::effective)
            .and_then(|project| project.plan_first_default)
            .unwrap_or(false);
        for task in created.iter_mut() {
            task.plan_first = plan_first;
        }
        let count = created.len();
        if count > 0 {
            self.update(move |state| {
                state.tasks.extend(created);
                Ok(())
            })?;
        }
        Ok((count, issues.len() - count))
    }

    /// Changes who builds a task, with which model and effort. A prepared
    /// session keeps the old choice, so it is detached and the next run
    /// prepares a new one.
    pub fn set_task_agent(
        &mut self,
        id: &str,
        agent: Agent,
        model: &str,
        effort: &str,
    ) -> Result<&State> {
        self.set_task_agent_with(id, agent, None, model, effort)
    }

    /// As [`Self::set_task_agent`], naming the ACP agent when `agent` is
    /// [`Agent::Acp`].
    pub fn set_task_agent_with(
        &mut self,
        id: &str,
        agent: Agent,
        acp_agent: Option<String>,
        model: &str,
        effort: &str,
    ) -> Result<&State> {
        if agent == Agent::Acp {
            crate::provider::acp_agents::find(&self.state().settings, acp_agent.as_deref())?;
        }
        let acp_agent = acp_agent.filter(|_| agent == Agent::Acp);
        let model = model_name(model)?;
        ensure!(
            effort.is_empty() || crate::provider::EFFORTS.contains(&effort),
            "Invalid effort."
        );
        let effort = (!effort.is_empty()).then(|| effort.to_string());
        let id = id.to_string();
        self.update(move |state| {
            let Some(index) = find_task_index(state, &id) else {
                bail!("Task not found.")
            };
            // An account belongs to one agent; switching agent lets it go.
            let keeps_account = state.tasks[index]
                .profile_id
                .as_ref()
                .is_none_or(|profile| {
                    state
                        .profiles
                        .iter()
                        .any(|p| &p.id == profile && p.agent == agent)
                });
            let task = &mut state.tasks[index];
            ensure!(
                task.status != TaskStatus::Building,
                "Stop the task session before editing the task."
            );
            if !keeps_account {
                task.profile_id = None;
            }
            if task.agent != agent
                || task.acp_agent != acp_agent
                || task.model != model
                || task.effort != effort
            {
                task.agent = agent;
                task.acp_agent = acp_agent;
                task.model = model;
                task.effort = effort;
                task.session_id = None;
            }
            Ok(())
        })
    }

    pub fn add_profile(&mut self, label: &str, agent: Agent) -> Result<&State> {
        text(label, "account label", 100, true)?;
        let label = label.trim().to_string();
        self.update(move |state| {
            let taken = state.profiles.iter().any(|profile| {
                profile.agent == agent && profile.label.to_lowercase() == label.to_lowercase()
            });
            ensure!(!taken, "That account label already exists.");
            state.profiles.push(Profile {
                id: new_id(),
                label,
                agent,
                provider: None,
                unknown: Default::default(),
            });
            Ok(())
        })
    }
}
