//! Who does each stage of a task: the agent, account, model and effort a
//! project names for a role, and what one task says instead.
//!
//! The builder's, reviewer's and QA agent's names also stand in the
//! project's own `default_agent`, `review_agent` and `qa_agent`, which came
//! first and which `convoy.json` fills; a stage's model and effort count only
//! while its agent is still the one they were chosen for.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::model::{Agent, Project, Role, Session, State, Task};
use crate::workspace::{NewSession, Workspace};
use crate::{bail, ensure, Result};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StageAgent {
    pub agent: Agent,
    /// Which ACP agent, when `agent` is [`Agent::Acp`].
    #[serde(rename = "acpAgent", default, skip_serializing_if = "Option::is_none")]
    pub acp_agent: Option<String>,
    /// The account it runs on; none is the system login.
    #[serde(rename = "profileID", default, skip_serializing_if = "Option::is_none")]
    pub profile_id: Option<String>,
    /// None is the agent's default, as for `effort`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

pub type Stages = BTreeMap<Role, StageAgent>;

impl StageAgent {
    /// The new session is this agent's.
    pub fn give(self, input: &mut NewSession) {
        input.agent = self.agent;
        input.acp_agent = self.acp_agent;
        input.profile_id = self.profile_id;
        input.model = self.model.unwrap_or_default();
        input.effort = self.effort.unwrap_or_default();
    }
}

/// The project as one of its tasks sees it: `convoy.json` under its own
/// settings, and the task's own choice of agents over both.
pub fn project_for(project: &Project, task: &Task) -> Project {
    let mut project = crate::project_file::effective(project);
    for (role, who) in &task.stages {
        name(&mut project, *role, Some(who));
        project.stages.insert(*role, who.clone());
    }
    project
}

/// Writes a stage's agent where the project keeps it. The builder's is the
/// default agent of the project.
fn name(project: &mut Project, role: Role, who: Option<&StageAgent>) {
    let agent = who.map(|who| who.agent);
    let acp = who.and_then(|who| who.acp_agent.clone());
    let profile = who.and_then(|who| who.profile_id.clone());
    match role {
        Role::Build => {
            project.default_agent = agent;
            project.default_acp_agent = acp;
            project.default_profile = profile;
        }
        Role::Review => {
            project.review_agent = agent;
            project.review_acp_agent = acp;
            project.review_profile = profile;
        }
        Role::Qa => {
            project.qa_agent = agent;
            project.qa_acp_agent = acp;
            project.qa_profile = profile;
        }
        Role::Plan | Role::Pr | Role::Docs => {}
    }
}

/// What a project says of a stage; none when it leaves the stage to the
/// task's own agent or, for the review, to the other agent.
pub fn of_project(project: &Project, role: Role) -> Option<StageAgent> {
    let saved = project.stages.get(&role);
    let (agent, acp_agent, profile_id) = match role {
        Role::Build => (
            project.default_agent,
            project.default_acp_agent.clone(),
            project.default_profile.clone(),
        ),
        Role::Review => (
            project.review_agent,
            project.review_acp_agent.clone(),
            project.review_profile.clone(),
        ),
        Role::Qa => (
            project.qa_agent,
            project.qa_acp_agent.clone(),
            project.qa_profile.clone(),
        ),
        Role::Plan | Role::Pr | Role::Docs => return saved.cloned(),
    };
    let agent = agent?;
    let saved = saved.filter(|saved| saved.agent == agent && saved.acp_agent == acp_agent);
    Some(StageAgent {
        agent,
        acp_agent,
        profile_id,
        model: saved.and_then(|saved| saved.model.clone()),
        effort: saved.and_then(|saved| saved.effort.clone()),
    })
}

/// Who does a stage of this task: its own choice, the project's, or else
/// the task's builder — and, for a review, the other agent from it.
pub fn of_task(workspace: &Workspace, task: &Task, role: Role) -> StageAgent {
    in_project(seen(workspace.state(), task).as_ref(), task, role)
}

/// [`of_task`] for every stage, as the window shows them.
pub fn all(state: &State, task: &Task) -> Stages {
    let project = seen(state, task);
    Role::ALL
        .into_iter()
        .map(|role| (role, in_project(project.as_ref(), task, role)))
        .collect()
}

fn seen(state: &State, task: &Task) -> Option<Project> {
    let mut projects = state.projects.iter();
    projects
        .find(|project| project.id == task.project_id)
        .map(|project| project_for(project, task))
}

fn in_project(project: Option<&Project>, task: &Task, role: Role) -> StageAgent {
    let builder = StageAgent {
        agent: task.agent,
        acp_agent: task.acp_agent.clone(),
        profile_id: task.profile_id.clone(),
        model: task.model.clone(),
        effort: task.effort.clone(),
    };
    if role == Role::Build {
        return builder;
    }
    match project.and_then(|project| of_project(project, role)) {
        Some(named) => named,
        None if role == Role::Review => plain(task.agent.reviewer()),
        None => builder,
    }
}

/// Who reviews a builder's session, whether or not it works on a task.
pub fn reviewer(workspace: &Workspace, builder: &Session) -> StageAgent {
    let task = builder.task_id.as_deref().and_then(|id| {
        let tasks = &workspace.state().tasks;
        tasks.iter().find(|task| task.id == id)
    });
    workspace
        .project(&builder.project_id)
        .ok()
        .and_then(|project| match task {
            Some(task) => of_project(&project_for(project, task), Role::Review),
            None => of_project(&crate::project_file::effective(project), Role::Review),
        })
        .unwrap_or_else(|| plain(builder.agent.reviewer()))
}

fn plain(agent: Agent) -> StageAgent {
    StageAgent {
        agent,
        acp_agent: None,
        profile_id: None,
        model: None,
        effort: None,
    }
}

/// Checked against the agents and accounts there are. A level of effort the
/// agent does not have is left out rather than refused: it is what stays
/// chosen when the agent changes.
fn checked(state: &State, mut who: StageAgent) -> Result<StageAgent> {
    let filled = |value: Option<String>| {
        value
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
    };
    who.model = filled(who.model);
    who.profile_id = filled(who.profile_id);
    who.effort =
        filled(who.effort).filter(|effort| crate::provider::valid_effort(who.agent, effort));
    if let Some(model) = &who.model {
        ensure!(
            crate::json::utf16_len(model) <= 100 && crate::patterns::MODEL.is_match(model),
            "Invalid model name."
        );
    }
    if who.agent == Agent::Acp {
        crate::provider::acp_agents::find(&state.settings, who.acp_agent.as_deref())?;
    } else {
        who.acp_agent = None;
    }
    if let Some(profile) = &who.profile_id {
        ensure!(
            state
                .profiles
                .iter()
                .any(|item| &item.id == profile && item.agent == who.agent),
            "That account is not one of this agent's."
        );
    }
    Ok(who)
}

impl Workspace {
    /// Sets who does a stage in a project; none goes back to the default.
    pub fn set_project_stage(
        &mut self,
        id: &str,
        role: Role,
        who: Option<StageAgent>,
    ) -> Result<&State> {
        let who = who.map(|who| checked(self.state(), who)).transpose()?;
        let id = id.to_string();
        self.update(move |state| {
            let Some(project) = state.projects.iter_mut().find(|project| project.id == id) else {
                bail!("Project not found.")
            };
            name(project, role, who.as_ref());
            match who {
                Some(who) => project.stages.insert(role, who),
                None => project.stages.remove(&role),
            };
            Ok(())
        })
    }

    /// Sets who does a stage of one task; none follows its project again.
    /// The builder is the task's own agent.
    pub fn set_task_stage(
        &mut self,
        id: &str,
        role: Role,
        who: Option<StageAgent>,
    ) -> Result<&State> {
        let who = who.map(|who| checked(self.state(), who)).transpose()?;
        let Some(task) = self.state().tasks.iter().find(|task| task.id == id) else {
            bail!("Task unavailable.")
        };
        if role == Role::Build {
            let project = crate::project_file::effective(self.project(&task.project_id)?);
            let who = who
                .or_else(|| of_project(&project, Role::Build))
                .unwrap_or_else(|| plain(self.state().settings.default_agent));
            // Chosen before its account, which must be one of the agent's.
            self.set_task_agent_with(
                id,
                who.agent,
                who.acp_agent,
                who.model.as_deref().unwrap_or_default(),
                who.effort.as_deref().unwrap_or_default(),
            )?;
            return self.set_task_account(id, who.profile_id);
        }
        let id = id.to_string();
        self.update(move |state| {
            let Some(task) = state.tasks.iter_mut().find(|task| task.id == id) else {
                bail!("Task unavailable.")
            };
            match who {
                Some(who) => task.stages.insert(role, who),
                None => task.stages.remove(&role),
            };
            Ok(())
        })
    }
}
