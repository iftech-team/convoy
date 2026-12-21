//! Retrying a failed task: continued in its own conversation and told what
//! went wrong, or started over; and the project's automatic retries, which
//! stop at their number and never undo a stop a person made.

mod common;

use common::fixture;
use convoy_core::model::{Agent, PublishMode, TaskStatus};
use convoy_core::planning::TaskInput;
use convoy_core::retry::{self, Retry};
use convoy_core::session::{finish_session, ExitCause};
use convoy_core::workspace::Workspace;

fn failed_task(workspace: &mut Workspace, project: &str) -> (String, String) {
    workspace
        .save_task(TaskInput {
            skills: None,
            id: None,
            project_id: project.to_string(),
            spec_id: None,
            title: "Build it".into(),
            details: "Do the thing".into(),
            findings: String::new(),
            agent: Agent::Claude,
            acp_agent: None,
            mode: PublishMode::None,
            auto_review: false,
        })
        .unwrap();
    let id = workspace.state().tasks[0].id.clone();
    workspace.prepare_task(&id, None).unwrap();
    let session = workspace.state().tasks[0].session_id.clone().unwrap();
    workspace
        .update(|state| {
            state.sessions[0].started = true;
            state.tasks[0].status = TaskStatus::Building;
            state.tasks[0].stage_run = Some("run-1".into());
            Ok(())
        })
        .unwrap();
    finish_session(workspace, &session, ExitCause::Exited(1)).unwrap();
    assert_eq!(workspace.state().tasks[0].status, TaskStatus::Failed);
    (id, session)
}

fn set_retries(workspace: &mut Workspace, retries: u32) {
    workspace
        .update(move |state| {
            state.projects[0].task_retries = Some(retries);
            Ok(())
        })
        .unwrap();
}

#[test]
fn a_retry_continues_the_conversation_and_tells_the_agent_what_happened() {
    let fixture = fixture();
    let (mut workspace, project) = fixture.with_project();
    let (id, session) = failed_task(&mut workspace, &project);

    retry::retry_task(&mut workspace, &id, Retry::Continue, "retry").unwrap();
    let task = &workspace.state().tasks[0];
    assert_eq!(
        task.session_id.as_deref(),
        Some(session.as_str()),
        "the same session"
    );
    assert_eq!(task.attempts, 1);
    assert_eq!(task.started_by.as_deref(), Some("retry"));
    let note = workspace
        .session(&session)
        .unwrap()
        .resume_prompt
        .clone()
        .unwrap();
    assert!(note.contains("Agent exited with code 1."), "{note}");
    assert!(
        note.contains("run-1.done.json"),
        "it still reports on its run: {note}"
    );

    // Preparing it keeps that session: it resumes, with the note.
    workspace.prepare_task(&id, None).unwrap();
    assert_eq!(
        workspace.state().tasks[0].session_id.as_deref(),
        Some(session.as_str())
    );

    // Only a failed task is retried.
    workspace
        .update(|state| {
            state.tasks[0].status = TaskStatus::Review;
            Ok(())
        })
        .unwrap();
    assert!(retry::retry_task(&mut workspace, &id, Retry::Continue, "retry").is_err());
}

#[test]
fn starting_over_archives_the_old_session_and_prepares_a_new_one() {
    let fixture = fixture();
    let (mut workspace, project) = fixture.with_project();
    let (id, old) = failed_task(&mut workspace, &project);

    retry::retry_task(&mut workspace, &id, Retry::Fresh, "retry").unwrap();
    assert_eq!(workspace.state().tasks[0].session_id, None);
    assert!(workspace.session(&old).unwrap().is_archived());
    workspace.prepare_task(&id, None).unwrap();
    let new = workspace.state().tasks[0].session_id.clone().unwrap();
    assert_ne!(new, old);
    assert!(
        !workspace.session(&new).unwrap().started,
        "a new conversation"
    );
}

#[test]
fn automatic_retries_stop_at_their_number_and_never_follow_a_stop() {
    let fixture = fixture();
    let (mut workspace, project) = fixture.with_project();
    let (id, session) = failed_task(&mut workspace, &project);

    // Off unless the project asks.
    assert_eq!(
        retry::auto_retry(&mut workspace, &session, false).unwrap(),
        None
    );

    set_retries(&mut workspace, 2);
    // A person stopping it is not a crash.
    assert_eq!(
        retry::auto_retry(&mut workspace, &session, true).unwrap(),
        None
    );

    for attempt in 1..=2 {
        assert_eq!(
            retry::auto_retry(&mut workspace, &session, false)
                .unwrap()
                .as_deref(),
            Some(id.as_str()),
            "attempt {attempt}"
        );
        assert_eq!(
            workspace.state().tasks[0].started_by.as_deref(),
            Some("auto-retry")
        );
        // It crashes again.
        workspace
            .update(|state| {
                state.tasks[0].status = TaskStatus::Building;
                Ok(())
            })
            .unwrap();
        finish_session(&mut workspace, &session, ExitCause::Exited(1)).unwrap();
    }
    assert_eq!(
        retry::auto_retry(&mut workspace, &session, false).unwrap(),
        None,
        "out of retries: it stays failed"
    );
    assert_eq!(workspace.state().tasks[0].attempts, 2);

    // A run that ends well starts the count again.
    workspace
        .update(|state| {
            state.tasks[0].status = TaskStatus::Building;
            Ok(())
        })
        .unwrap();
    finish_session(&mut workspace, &session, ExitCause::Exited(0)).unwrap();
    assert_eq!(workspace.state().tasks[0].attempts, 0);
}

#[test]
fn who_started_a_task_is_kept() {
    let fixture = fixture();
    let (mut workspace, project) = fixture.with_project();
    let (id, _) = failed_task(&mut workspace, &project);
    retry::mark_started_by(&mut workspace, &id, "queue").unwrap();
    assert_eq!(
        workspace.state().tasks[0].started_by.as_deref(),
        Some("queue")
    );
    assert!(retry::mark_started_by(&mut workspace, &id, "someone").is_err());
}
