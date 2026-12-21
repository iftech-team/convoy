//! Forking a session: a new session resumes a copy of the conversation, and
//! the original keeps its own.

mod common;

use convoy_core::workspace::model::Agent;
use convoy_core::workspace::NewSession;
use convoy_core::Storage;
use std::fs;

const OLD: &str = "3926fda8-e9ef-4264-b8fd-3410fdf52352";

#[test]
fn a_fork_resumes_a_copy_and_leaves_the_original_alone() {
    let fixture = common::fixture();
    let (mut workspace, project_id) = fixture.with_project();
    let home = fixture.path().join("claude-home");
    let folder = home.join("projects/-work");
    fs::create_dir_all(&folder).unwrap();
    fs::write(
        folder.join(format!("{OLD}.jsonl")),
        format!("{{\"sessionId\":\"{OLD}\"}}\n"),
    )
    .unwrap();

    let mut input = NewSession::new(project_id, Agent::Claude, "Refactor parser");
    input.prompt = "Start here".into();
    workspace.add_session(input).unwrap();
    let id = workspace.state().sessions[0].id.clone();
    let home_for = home.clone();
    workspace
        .update(move |state| {
            let session = &mut state.sessions[0];
            session.started = true;
            session.provider_id = OLD.into();
            session.agent_home = Some(home_for);
            Ok(())
        })
        .unwrap();

    let storage = Storage::new(fixture.path().join("state"));
    let forked = convoy_core::session::fork_session(&mut workspace, &storage, &id).unwrap();
    let fork = workspace.session(&forked).unwrap().clone();
    assert_ne!(fork.provider_id, OLD);
    assert!(fork.started, "a fork resumes; it never starts afresh");
    assert_eq!(fork.title, "Refactor parser · fork");
    assert!(fork.prompt.is_empty(), "the first prompt is not sent again");
    let copy = fs::read_to_string(folder.join(format!("{}.jsonl", fork.provider_id))).unwrap();
    assert!(copy.contains(&fork.provider_id) && !copy.contains(OLD));
    assert_eq!(workspace.session(&id).unwrap().provider_id, OLD);

    // A session that never ran has nothing to fork.
    let mut fresh = NewSession::new(
        workspace.state().projects[0].id.clone(),
        Agent::Claude,
        "New",
    );
    fresh.prompt = String::new();
    workspace.add_session(fresh).unwrap();
    let unstarted = workspace.state().sessions.last().unwrap().id.clone();
    assert!(convoy_core::session::fork_session(&mut workspace, &storage, &unstarted).is_err());
}
