//! Trying a failed task again.
//!
//! A task fails when its agent's process ends badly: it crashed, the agent
//! was not found, or someone stopped it. Two ways back:
//!
//! * **Continue**: the same session resumes its conversation and is told
//!   what happened, so it checks what it already did and finishes.
//! * **Start over**: the old session is archived and the next run prepares
//!   a new one from the task's brief, as the first run did.
//!
//! A project may retry by itself ([`auto_retry`]): a crash, never a stop a
//! person made, is continued up to the project's number of times before the
//! task is left failed and the queue pauses. A run that ends well starts the
//! count again.

use crate::model::{Session, TaskStatus};
use crate::stage::{self, Stage};
use crate::workspace::{find_task_index, new_id, Workspace};
use crate::{bail, ensure, Result};

/// How a failed task is tried again.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Retry {
    Continue,
    Fresh,
}

/// What the agent is told when its conversation resumes after a failure.
pub fn prompt(error: Option<&str>, done_file: &std::path::Path) -> String {
    let what = error
        .map(str::trim)
        .filter(|error| !error.is_empty())
        .map(|error| format!(": {error}"))
        .unwrap_or_else(|| ".".to_string());
    format!(
        "Your previous run of this task ended before it finished{what}\n\nPick up where you left off: check what is already done, finish the task and verify it. When everything is done, {}.",
        stage::closing(Stage::Build, done_file)
    )
}

/// Readies a failed task to run again, `by` saying who asked (`retry` or
/// `auto-retry`). Starting it is the caller's, as for any task.
pub fn retry_task(workspace: &mut Workspace, id: &str, how: Retry, by: &str) -> Result<()> {
    let state = workspace.state();
    let Some(task) = state.tasks.iter().find(|task| task.id == id) else {
        bail!("Task unavailable.")
    };
    ensure!(
        task.status == TaskStatus::Failed,
        "Only a failed task can be retried."
    );
    let session = task
        .session_id
        .as_deref()
        .and_then(|session_id| {
            state
                .sessions
                .iter()
                .find(|session| session.id == session_id)
        })
        .filter(|session| session.started && !session.is_archived())
        .cloned();
    // Nothing to continue: a fresh start is the only way.
    let how = if session.is_none() { Retry::Fresh } else { how };
    let run = task.stage_run.clone().unwrap_or_else(new_id);
    let note = prompt(
        task.last_error.as_deref(),
        &stage::file(workspace, Stage::Build, &run),
    );
    let id = id.to_string();
    let by = by.to_string();
    workspace.update(move |state| {
        let Some(index) = find_task_index(state, &id) else {
            bail!("Task unavailable.")
        };
        let task = &mut state.tasks[index];
        task.attempts += 1;
        task.started_by = Some(by);
        match how {
            Retry::Continue => {
                task.stage_run = Some(run);
                let session_id = task.session_id.clone();
                if let Some(session) = state
                    .sessions
                    .iter_mut()
                    .find(|session| Some(&session.id) == session_id.as_ref())
                {
                    session.resume_prompt = Some(note);
                }
            }
            Retry::Fresh => {
                let old = task.session_id.take();
                task.stage_run = None;
                if let Some(session) = state
                    .sessions
                    .iter_mut()
                    .find(|session| Some(&session.id) == old.as_ref())
                {
                    archive(session);
                }
            }
        }
        Ok(())
    })?;
    Ok(())
}

fn archive(session: &mut Session) {
    session.archived = Some(true);
    session.resume_prompt = None;
}

/// After a session's process ended badly: when its task's project retries
/// by itself and has tries left, readies the task to continue and returns
/// its id. A stop a person made is never retried.
pub fn auto_retry(
    workspace: &mut Workspace,
    session_id: &str,
    stopped: bool,
) -> Result<Option<String>> {
    if stopped {
        return Ok(None);
    }
    let state = workspace.state();
    let Some(task) = state.tasks.iter().find(|task| {
        task.session_id.as_deref() == Some(session_id) && task.status == TaskStatus::Failed
    }) else {
        return Ok(None);
    };
    let allowed = state
        .projects
        .iter()
        .find(|project| project.id == task.project_id)
        .and_then(|project| project.task_retries)
        .unwrap_or(0);
    if task.attempts >= allowed {
        return Ok(None);
    }
    let id = task.id.clone();
    retry_task(workspace, &id, Retry::Continue, "auto-retry")?;
    Ok(Some(id))
}

/// Who started the task's latest build, for the "why it runs" line.
pub fn mark_started_by(workspace: &mut Workspace, id: &str, by: &str) -> Result<()> {
    ensure!(
        matches!(by, "you" | "queue" | "retry" | "auto-retry"),
        "Unknown starter."
    );
    let id = id.to_string();
    let by = by.to_string();
    workspace.update(move |state| {
        if let Some(index) = find_task_index(state, &id) {
            state.tasks[index].started_by = Some(by);
        }
        Ok(())
    })?;
    Ok(())
}
