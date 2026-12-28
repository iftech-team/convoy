use super::*;
use crate::model::PublishMode;
use crate::pipeline::{self, Context};
use crate::planning::TaskInput;
use crate::workspace::{NewSession, ProjectPatch, SettingsPatch};

struct World {
    _dir: tempfile::TempDir,
    workspace: Workspace,
    project: String,
}

fn world() -> World {
    let dir = tempfile::tempdir().unwrap();
    let folder = dir.path().join("app");
    std::fs::create_dir_all(&folder).unwrap();
    let mut workspace = Workspace::load(dir.path().join("workspace.json")).unwrap();
    workspace.add_project(&folder).unwrap();
    let project = workspace.state().projects[0].id.clone();
    World {
        _dir: dir,
        workspace,
        project,
    }
}

impl World {
    fn add(&mut self, title: &str, change: impl FnOnce(&mut NewSession)) -> Session {
        let mut input = NewSession::new(self.project.clone(), Agent::Claude, title);
        change(&mut input);
        let state = self.workspace.add_session(input).unwrap();
        state.sessions.last().unwrap().clone()
    }

    fn started(&mut self, title: &str) -> Session {
        let id = self.add(title, |_| {}).id;
        self.edit(&id, |session| session.started = true)
    }

    fn edit(&mut self, id: &str, change: impl FnOnce(&mut Session)) -> Session {
        let wanted = id.to_string();
        self.workspace
            .update(move |state| {
                change(
                    state
                        .sessions
                        .iter_mut()
                        .find(|session| session.id == wanted)
                        .unwrap(),
                );
                Ok(())
            })
            .unwrap();
        self.workspace.session(id).unwrap().clone()
    }

    /// A task whose builder has started, reviewed and tested by the project.
    fn task(&mut self) -> (String, Session) {
        self.workspace
            .edit_project(
                &self.project.clone(),
                ProjectPatch {
                    test_commands: Some("npm test".into()),
                    qa_auto: Some(true),
                    qa_agent: Some("claude".into()),
                    ..Default::default()
                },
            )
            .unwrap();
        self.workspace
            .save_task(TaskInput {
                id: None,
                project_id: self.project.clone(),
                spec_id: None,
                title: "Fix the login".into(),
                details: "It loops.".into(),
                findings: String::new(),
                agent: Agent::Claude,
                acp_agent: None,
                mode: PublishMode::None,
                auto_review: true,
                skills: None,
            })
            .unwrap();
        let task = self.workspace.state().tasks[0].id.clone();
        self.workspace.prepare_task(&task, None).unwrap();
        let builder = self.workspace.state().tasks[0].session_id.clone().unwrap();
        let builder = self.edit(&builder, |session| session.started = true);
        (task, builder)
    }
}

fn quiet() -> HashMap<String, String> {
    HashMap::new()
}

#[test]
fn a_builder_knows_what_checks_it_next_and_then_how_that_went() {
    let mut world = world();
    let (task, builder) = world.task();
    let told = instructions(&world.workspace, &builder).unwrap();
    assert!(told.contains("You are the builder"), "{told}");
    assert!(
        told.contains(
            "Convoy runs the project's checks, then a review by Codex, then end-to-end QA by Claude Code."
        ),
        "{told}"
    );
    assert!(told.contains("for up to 2 rounds"), "{told}");
    assert!(!told.contains("So far"), "nothing happened yet: {told}");

    // The review runs, and fails.
    let running = |_: &str| false;
    let context = Context {
        skills: None,
        running: &running,
    };
    pipeline::handle(
        &mut world.workspace,
        &context,
        &task,
        pipeline::Event::ChecksPassed,
    )
    .unwrap();
    let reviewer = world.workspace.state().tasks[0]
        .review
        .as_ref()
        .unwrap()
        .session_id
        .clone()
        .unwrap();
    let reviewer = world.workspace.session(&reviewer).unwrap().clone();
    let told = instructions(&world.workspace, &reviewer).unwrap();
    assert!(told.contains("You are the reviewer"), "{told}");
    assert!(
        told.contains(&format!("session {}'s", builder.id)),
        "{told}"
    );
    assert!(told.contains("The verdict is yours alone"), "{told}");
    assert!(!told.contains("start_helper"), "a reviewer only looks");
    assert!(!may_delegate(&world.workspace, &reviewer));

    world
        .workspace
        .update(|state| {
            let review = state.tasks[0].review.as_mut().unwrap();
            review.status = ReviewStatus::Failed;
            review.findings = "1. It still loops on Safari.".into();
            Ok(())
        })
        .unwrap();
    let states = quiet();
    let live = Live {
        running: &running,
        states: &states,
    };
    let place = place(&world.workspace, &builder, &live).unwrap();
    let stages = place.task.unwrap().stages;
    let names: Vec<_> = stages
        .iter()
        .map(|stage| (stage.stage.as_str(), stage.status.as_str()))
        .collect();
    assert_eq!(
        names,
        [
            ("build", "working"),
            ("checks", "planned"),
            ("review", "failed"),
            ("qa", "planned")
        ]
    );
    assert_eq!(stages[2].findings, "1. It still loops on Safari.");
    assert_eq!(stages[2].session.as_deref(), Some(reviewer.id.as_str()));
    assert!(place.reviews.is_empty(), "the task's own review is a step");
    let told = instructions(&world.workspace, &builder).unwrap();
    assert!(told.contains("So far (round 0): review: failed"), "{told}");
}

#[test]
fn a_session_without_a_task_is_told_that_nothing_checks_it() {
    let mut world = world();
    let session = world.started("Look around");
    let told = instructions(&world.workspace, &session).unwrap();
    assert!(told.contains("Nothing is checked automatically"), "{told}");
    assert!(told.contains("request_review"), "{told}");
}

#[test]
fn peers_are_the_projects_other_open_sessions() {
    let mut world = world();
    let me = world.started("Me");
    let other = world.started("Other");
    let gone = world.started("Gone");
    world.edit(&gone.id, |session| session.archived = Some(true));
    let fresh = world.add("Fresh", |_| {});
    let elsewhere = tempfile::tempdir().unwrap();
    world.workspace.add_project(elsewhere.path()).unwrap();
    let far = world.workspace.state().projects[1].id.clone();
    let far = world.add("Far", |input| input.project_id = far.clone());

    let states = HashMap::from([(other.id.clone(), "waiting".to_string())]);
    let other_runs = other.id.clone();
    let running = move |id: &str| id == other_runs;
    let live = Live {
        running: &running,
        states: &states,
    };
    let list = peers(&world.workspace, &me, &live);
    let seen: Vec<_> = list
        .iter()
        .map(|peer| (peer.title.as_str(), peer.state.as_str(), peer.same_folder))
        .collect();
    assert_eq!(
        seen,
        [("Fresh", "not_started", true), ("Other", "waiting", true)]
    );

    for (id, why) in [
        (&me.id, "itself"),
        (&gone.id, "archived"),
        (&far.id, "no session"),
    ] {
        let error = target(&world.workspace, &me, id).unwrap_err().to_string();
        assert!(error.contains(why), "{error}");
    }
    let error = compose(&world.workspace, &me, &fresh.id, "Hi").unwrap_err();
    assert!(error.to_string().contains("not started"), "{error}");
}

#[test]
fn a_message_says_who_sent_it_and_waits_for_a_closed_session() {
    let mut world = world();
    let me = world.started("API");
    let other = world.started("Web");
    let mail = compose(&world.workspace, &me, &other.id, " Which port? ").unwrap();
    assert!(mail.text.starts_with(&mail.mark()), "{}", mail.text);
    assert!(is_message(&mail.text));
    assert!(mail.text.contains("“API” (Claude Code, session "));
    assert!(mail.text.contains("not from the person"));
    assert!(compose(&world.workspace, &me, &other.id, "  ").is_err());
    assert!(compose(
        &world.workspace,
        &me,
        &other.id,
        &"a".repeat(MESSAGE_LIMIT + 1)
    )
    .is_err());

    leave(&mut world.workspace, &mail).unwrap();
    let again = compose(&world.workspace, &me, &other.id, "And the host?").unwrap();
    leave(&mut world.workspace, &again).unwrap();
    // QA's findings do not push the messages out.
    crate::qa::queue_feedback(&mut world.workspace, &other.id, "Fix the tests.").unwrap();
    let kept = world
        .workspace
        .session(&other.id)
        .unwrap()
        .resume_prompt
        .clone()
        .unwrap();
    for part in ["Fix the tests.", "Which port?", "And the host?"] {
        assert!(kept.contains(part), "{part} missing in {kept}");
    }
}

#[test]
fn the_mailbox_keeps_order_and_stops_a_loop() {
    let mut world = world();
    let me = world.started("A");
    let other = world.started("B");
    let mut mailbox = Mailbox::default();
    let first = compose(&world.workspace, &me, &other.id, "one").unwrap();
    let second = compose(&world.workspace, &me, &other.id, "two").unwrap();
    mailbox.put(first.clone()).unwrap();
    mailbox.put(second.clone()).unwrap();
    assert_eq!(mailbox.due(5), vec![first.clone()], "one at a time");
    mailbox.postpone(&first.code, 100);
    assert!(mailbox.due(50).is_empty(), "the second waits its turn");
    assert_eq!(mailbox.due(100).len(), 1);
    mailbox.remove(&first.code);
    assert_eq!(mailbox.due(5), vec![second]);

    for _ in 0..MAX_SENT {
        mailbox.allow("a", 1_000).unwrap();
    }
    assert!(mailbox.allow("a", 2_000).is_err());
    assert!(mailbox.allow("b", 2_000).is_ok(), "each on its own");
    assert!(mailbox.allow("a", 1_001 + WINDOW_MS).is_ok());
}

#[test]
fn helpers_and_disconnected_sessions_start_nothing() {
    let mut world = world();
    let me = world.started("Lead");
    assert!(may_delegate(&world.workspace, &me));
    let lead = me.id.clone();
    let helper = world.started("Helper");
    let helper = world.edit(&helper.id, |session| session.parent_id = Some(lead));
    assert!(!may_delegate(&world.workspace, &helper));
    world
        .workspace
        .save_settings(SettingsPatch {
            connect_sessions: Some(false),
            ..Default::default()
        })
        .unwrap();
    assert!(!connected(&world.workspace, &me));
    assert!(!may_delegate(&world.workspace, &me));
}

/// Only a Claude chat that can start a terminal helper is told to publish
/// through one: a terminal has the tools itself, and nobody else could.
#[test]
fn a_claude_chat_publishes_artifacts_through_a_terminal_helper() {
    let mut world = world();
    let id = world.started("Builder").id;
    let told = |world: &World, id: &str| {
        let session = world.workspace.session(id).unwrap().clone();
        instructions(&world.workspace, &session)
            .unwrap()
            .contains("artifact")
    };
    let patch = |world: &mut World, hooks: bool| {
        world
            .workspace
            .save_settings(SettingsPatch {
                chat_view: Some(true),
                status_hooks: Some(hooks),
                ..Default::default()
            })
            .unwrap();
    };
    patch(&mut world, true);
    world.edit(&id, |session| session.view = Some("terminal".into()));
    assert!(!told(&world, &id), "a terminal has them");
    world.edit(&id, |session| session.view = Some("chat".into()));
    assert!(told(&world, &id));
    patch(&mut world, false);
    assert!(
        !told(&world, &id),
        "a terminal helper could not be followed"
    );
    patch(&mut world, true);
    world.edit(&id, |session| session.agent = Agent::Codex);
    assert!(!told(&world, &id));
    world.edit(&id, |session| {
        session.agent = Agent::Claude;
        session.parent_id = Some("lead".into());
    });
    assert!(!told(&world, &id), "a helper starts none");
}
