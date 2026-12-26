//! Agents reached through ACP, in the roles Claude and Codex fill: building,
//! reviewing and testing a task.

mod common;

use common::fixture;
use convoy_core::model::{Agent, PublishMode};
use convoy_core::planning::TaskInput;
use convoy_core::qa;
use convoy_core::workspace::{ProjectPatch, Workspace};

fn task(workspace: &mut Workspace, project: &str, agent: Agent, acp: Option<&str>) -> String {
    workspace
        .save_task(TaskInput {
            id: None,
            project_id: project.into(),
            spec_id: None,
            title: "Add a health check".into(),
            details: "GET /health answers 200.".into(),
            findings: String::new(),
            agent,
            acp_agent: acp.map(str::to_string),
            mode: PublishMode::None,
            auto_review: false,
            skills: None,
        })
        .unwrap();
    let id = workspace.state().tasks.last().unwrap().id.clone();
    workspace.prepare_task(&id, None).unwrap();
    id
}

#[test]
fn an_acp_agent_reviews_and_tests_when_the_project_names_one() {
    let fixture = fixture();
    let (mut workspace, project) = fixture.with_project();
    workspace
        .edit_project(
            &project,
            ProjectPatch {
                qa_agent: Some("acp:antigravity".into()),
                review_agent: Some("acp:opencode".into()),
                ..ProjectPatch::default()
            },
        )
        .unwrap();
    let settings = workspace.project(&project).unwrap();
    assert_eq!(settings.qa_agent, Some(Agent::Acp));
    assert_eq!(settings.qa_acp_agent.as_deref(), Some("antigravity"));
    assert_eq!(settings.review_agent, Some(Agent::Acp));
    assert_eq!(settings.review_acp_agent.as_deref(), Some("opencode"));

    let id = task(&mut workspace, &project, Agent::Claude, None);
    let builder = workspace.state().tasks[0].session_id.clone().unwrap();

    let review = convoy_core::review::handoff(&workspace, &builder, "Review it.".into()).unwrap();
    assert_eq!(review.agent, Agent::Acp);
    assert_eq!(review.acp_agent.as_deref(), Some("opencode"));
    let builder_session = workspace.session(&builder).unwrap().clone();
    assert_eq!(
        convoy_core::review::reviewer_key(&workspace, &builder_session),
        "acp:opencode"
    );
    workspace.add_session(review).unwrap();
    let session = workspace.state().sessions.last().unwrap().clone();
    assert_eq!(session.acp_agent.as_deref(), Some("opencode"));
    assert_eq!(
        session.view.as_deref(),
        Some("chat"),
        "its brief is its first turn"
    );

    let tester = qa::handoff(&workspace, &id, Agent::Acp, "Test it.".into()).unwrap();
    assert_eq!(tester.acp_agent.as_deref(), Some("antigravity"));
    workspace.add_session(tester).unwrap();

    // Everything written loads again.
    let again = Workspace::load(&fixture.file).unwrap();
    assert_eq!(
        again.state().sessions.len(),
        workspace.state().sessions.len()
    );

    // Back to Claude: the ACP id goes with it.
    workspace
        .edit_project(
            &project,
            ProjectPatch {
                review_agent: Some("claude".into()),
                qa_agent: Some(String::new()),
                ..ProjectPatch::default()
            },
        )
        .unwrap();
    let settings = workspace.project(&project).unwrap();
    assert_eq!(settings.review_agent, Some(Agent::Claude));
    assert_eq!(settings.review_acp_agent, None);
    assert_eq!(settings.qa_agent, None);
    assert_eq!(settings.qa_acp_agent, None);
}

#[test]
fn an_acp_builder_is_reviewed_by_claude_unless_the_project_says_otherwise() {
    let fixture = fixture();
    let (mut workspace, project) = fixture.with_project();
    task(&mut workspace, &project, Agent::Acp, Some("opencode"));
    let builder = workspace.state().tasks[0].session_id.clone().unwrap();
    let session = workspace.session(&builder).unwrap().clone();
    assert_eq!(session.agent, Agent::Acp);
    assert_eq!(session.acp_agent.as_deref(), Some("opencode"));

    let review = convoy_core::review::handoff(&workspace, &builder, String::new()).unwrap();
    assert_eq!(review.agent, Agent::Claude);
    assert_eq!(review.acp_agent, None);
}

#[test]
fn an_unknown_acp_agent_is_refused() {
    let fixture = fixture();
    let (mut workspace, project) = fixture.with_project();
    let saved = workspace.save_task(TaskInput {
        id: None,
        project_id: project.clone(),
        spec_id: None,
        title: "x".into(),
        details: String::new(),
        findings: String::new(),
        agent: Agent::Acp,
        acp_agent: Some("nobody".into()),
        mode: PublishMode::None,
        auto_review: false,
        skills: None,
    });
    assert!(saved.is_err());
    assert!(workspace
        .edit_project(
            &project,
            ProjectPatch {
                qa_agent: Some("acp".into()),
                ..ProjectPatch::default()
            },
        )
        .is_err());
}

#[test]
fn deepseek_fills_every_role_as_claude_on_its_account() {
    let fixture = fixture();
    let (mut workspace, project) = fixture.with_project();
    // Not connected: DeepSeek cannot be picked.
    assert!(workspace
        .edit_project(
            &project,
            ProjectPatch {
                review_agent: Some("deepseek".into()),
                ..ProjectPatch::default()
            },
        )
        .is_err());

    workspace
        .update(|state| {
            state.profiles.push(convoy_core::model::Profile {
                id: "ds".into(),
                label: "DeepSeek".into(),
                agent: Agent::Claude,
                provider: Some("deepseek".into()),
                unknown: Default::default(),
            });
            Ok(())
        })
        .unwrap();
    workspace
        .edit_project(
            &project,
            ProjectPatch {
                default_agent: Some("deepseek".into()),
                review_agent: Some("deepseek".into()),
                qa_agent: Some("deepseek".into()),
                ..ProjectPatch::default()
            },
        )
        .unwrap();
    let settings = workspace.project(&project).unwrap().clone();
    assert_eq!(settings.review_agent, Some(Agent::Claude));
    assert_eq!(settings.review_profile.as_deref(), Some("ds"));
    assert_eq!(settings.qa_profile.as_deref(), Some("ds"));
    assert_eq!(settings.default_profile.as_deref(), Some("ds"));
    let profiles = workspace.state().profiles.clone();
    assert_eq!(
        convoy_core::provider::api::role_key(&profiles, Agent::Claude, None, Some("ds")),
        "deepseek"
    );
    assert_eq!(
        convoy_core::provider::api::role_key(&profiles, Agent::Claude, None, None),
        "claude"
    );

    let id = task(&mut workspace, &project, Agent::Codex, None);
    let builder = workspace.state().tasks[0].session_id.clone().unwrap();
    let review = convoy_core::review::handoff(&workspace, &builder, String::new()).unwrap();
    assert_eq!(
        (review.agent, review.profile_id.as_deref()),
        (Agent::Claude, Some("ds"))
    );
    let tester = qa::handoff(&workspace, &id, Agent::Claude, String::new()).unwrap();
    assert_eq!(tester.profile_id.as_deref(), Some("ds"));

    // Back to Claude: the account goes with it.
    workspace
        .edit_project(
            &project,
            ProjectPatch {
                review_agent: Some("claude".into()),
                ..ProjectPatch::default()
            },
        )
        .unwrap();
    let review = convoy_core::review::handoff(&workspace, &builder, String::new()).unwrap();
    assert_eq!(review.profile_id, None);
}

/// A chat whose agent died before opening a conversation (no sign-in, no
/// answer) was started, yet has nothing to reopen: it gets its brief again
/// rather than an empty conversation.
#[cfg(unix)]
#[test]
fn a_chat_that_never_opened_starts_with_its_brief_again() {
    use convoy_core::session::{plan_chat_launch, plan_launch};
    let fixture = fixture();
    let (mut workspace, project) = fixture.with_project();
    // Nothing is marked trusted in the user's own Antigravity.
    workspace
        .save_settings(convoy_core::workspace::SettingsPatch {
            auto_trust: Some(false),
            ..Default::default()
        })
        .unwrap();
    let mut input = common::new_session(&project, Agent::Acp, "Review");
    input.acp_agent = Some("antigravity".into());
    input.prompt = "Review it.".into();
    workspace.add_session(input).unwrap();
    let id = workspace.state().sessions[0].id.clone();
    let storage = convoy_core::Storage::new(fixture.path().join("state"));
    let app = std::path::Path::new("/bin/convoy");

    let first = plan_launch(&workspace, &storage, &id, app).unwrap();
    convoy_core::session::mark_started(&mut workspace, &first).unwrap();
    // Ran in a terminal, its id never learnt: the latest conversation.
    let terminal = plan_launch(&workspace, &storage, &id, app).unwrap();
    assert!(terminal.resume);
    assert!(terminal.spec.args[1].ends_with("'agy' '--continue'"));

    // Ran as a chat that never opened.
    let record = convoy_core::chat::history::acp_file(&storage.acp_chats(), &id);
    std::fs::create_dir_all(record.parent().unwrap()).unwrap();
    std::fs::write(&record, "").unwrap();
    let chat = plan_chat_launch(&workspace, &storage, &id, app).unwrap();
    assert_eq!(chat.first_prompt.as_deref(), Some("Review it."));
    let terminal = plan_launch(&workspace, &storage, &id, app).unwrap();
    assert!(terminal.spec.args[1].ends_with("'agy' '--prompt-interactive' 'Review it.'"));

    // Once a conversation opened, that one is resumed.
    convoy_core::session::record_provider_id(&mut workspace, &id, "c-1").unwrap();
    let chat = plan_chat_launch(&workspace, &storage, &id, app).unwrap();
    assert_eq!(chat.first_prompt, None);
    let terminal = plan_launch(&workspace, &storage, &id, app).unwrap();
    assert!(terminal.spec.args[1].ends_with("'agy' '--conversation' 'c-1'"));
}

/// Most agents of the registry speak ACP and have no terminal of their own.
#[cfg(unix)]
#[test]
fn an_agent_without_a_terminal_starts_as_a_chat() {
    use convoy_core::session::{plan_chat_launch, plan_launch};
    let fixture = fixture();
    let (mut workspace, project) = fixture.with_project();
    let mut agent = convoy_core::provider::acp_agents::builtins().remove(1);
    agent.id = "pi-acp".into();
    agent.registry = Some("pi-acp".into());
    agent.command = "npx".into();
    agent.args = vec!["-y".into(), "pi-acp".into()];
    agent.tui_command = None;
    workspace
        .update(move |state| {
            state.settings.acp_agents.push(agent);
            Ok(())
        })
        .unwrap();
    let mut input = common::new_session(&project, Agent::Acp, "QA");
    input.acp_agent = Some("pi-acp".into());
    input.prompt = "Test it.".into();
    workspace.add_session(input).unwrap();
    let id = workspace.state().sessions[0].id.clone();
    let storage = convoy_core::Storage::new(fixture.path().join("state"));
    let app = std::path::Path::new("/bin/convoy");

    let chat = plan_chat_launch(&workspace, &storage, &id, app).unwrap();
    assert!(chat.launch.spec.args[1].ends_with("'npx' '-y' 'pi-acp'"));
    assert_eq!(chat.first_prompt.as_deref(), Some("Test it."));
    assert!(plan_launch(&workspace, &storage, &id, app).is_err());
}

/// A terminal is handed the browser, Convoy's own server and what the agent is
/// told, without the user's own configuration of either agent being touched and
/// with the session's secret in no command line and no file others can read.
#[cfg(unix)]
#[test]
fn a_terminal_is_handed_what_a_chat_is() {
    use convoy_core::helpers::{ManagerLaunch, ENV_TOKEN};
    use convoy_core::session::plan_launch_with;
    use std::os::unix::fs::PermissionsExt;
    let launch = ManagerLaunch {
        token: "secret-token".into(),
        bin: "/opt/convoy/convoy".into(),
        requests: "/tmp/requests".into(),
    };
    for name in ["opencode", "antigravity"] {
        let fixture = fixture();
        let (mut workspace, project) = fixture.with_project();
        let set = |workspace: &mut convoy_core::Workspace, browser, connect| {
            workspace
                .save_settings(convoy_core::workspace::SettingsPatch {
                    auto_trust: Some(false),
                    agent_browser: Some(browser),
                    connect_sessions: Some(connect),
                    ..Default::default()
                })
                .unwrap();
        };
        set(&mut workspace, false, false);
        let mut input = common::new_session(&project, Agent::Acp, "Look");
        input.acp_agent = Some(name.into());
        input.prompt = "Look at it.".into();
        workspace.add_session(input).unwrap();
        let id = workspace.state().sessions[0].id.clone();
        let storage = convoy_core::Storage::new(fixture.path().join("state"));
        let app = std::path::Path::new("/bin/convoy");
        let plan = |workspace: &convoy_core::Workspace| {
            plan_launch_with(workspace, &storage, &id, app, Some(&launch)).unwrap()
        };
        let folder = storage.telemetry().join(format!("{id}.antigravity"));
        let read = |file: std::path::PathBuf| -> String {
            let mode = std::fs::metadata(&file).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600, "{}", file.display());
            std::fs::read_to_string(file).unwrap()
        };

        let bare = plan(&workspace).spec.args[1].clone();
        for part in ["--browser", "--session-mcp", "--standalone", "--add-dir"] {
            assert!(!bare.contains(part), "{bare}");
        }

        set(&mut workspace, true, true);
        let with = plan(&workspace);
        let command = &with.spec.args[1];
        assert_eq!(with.env[ENV_TOKEN], "secret-token");
        assert!(!command.contains("secret-token"), "{command}");
        let profile = storage.root().join("browser");
        if name == "opencode" {
            let told = storage.telemetry().join(format!("{id}.opencode.md"));
            let config = serde_json::json!({ "mcp": {
                "convoy": {
                    "type": "local",
                    "command": ["/opt/convoy/convoy", "--session-mcp", told],
                    "enabled": true,
                    "timeout": 180_000,
                },
                "convoy-browser": {
                    "type": "local",
                    "command": ["/bin/convoy", "--browser", profile, id],
                    "enabled": true,
                },
            } });
            let variable = format!("'OPENCODE_CONFIG_CONTENT={config}'");
            assert!(command.contains(&variable), "{command}");
            assert!(command.ends_with("'opencode' '--prompt' 'Look at it.'"));
            assert!(read(told).starts_with("## Convoy\n"));
        } else {
            let start = format!(
                "'agy' '--add-dir' '{}' '--prompt-interactive'",
                folder.display()
            );
            assert!(command.contains(&start), "{command}");
            let plugin = folder.join(".agents/plugins/convoy");
            assert!(read(plugin.join("rules/AGENTS.md")).starts_with("## Convoy\n"));
            assert!(read(plugin.join("plugin.json")).contains("\"name\":\"convoy\""));
            let config: serde_json::Value =
                serde_json::from_str(&read(plugin.join("mcp_config.json"))).unwrap();
            let servers = &config["mcpServers"];
            assert_eq!(servers["convoy"]["args"][0], "--session-mcp");
            assert_eq!(servers["convoy"]["env"][ENV_TOKEN], "secret-token");
            let args = serde_json::json!(["--browser", profile, id]);
            assert_eq!(servers["convoy-browser"]["args"], args);
        }
    }
}

/// Version 1 of opencode does not know `--standalone` and would not start.
#[cfg(unix)]
#[test]
fn only_an_opencode_with_a_shared_server_is_told_to_run_alone() {
    use convoy_core::provider::{acp_agents, mcp::LocalServer};
    use std::os::unix::fs::PermissionsExt;
    let fixture = fixture();
    let server = LocalServer {
        name: "convoy-browser".into(),
        command: "/bin/convoy".into(),
        args: Vec::new(),
        allowed: &[],
    };
    let handed = acp_agents::Handed {
        browser: Some(&server),
        ..Default::default()
    };
    let agents = acp_agents::builtins();
    let agent = agents.iter().find(|agent| agent.id == "opencode").unwrap();
    for (version, expected) in [
        ("1.4.2", "--prompt it's here\n"),
        ("opencode v2.0.20", "--standalone --prompt it's here\n"),
    ] {
        let fake = fixture.path().join("opencode");
        let script =
            format!("#!/bin/sh\n[ \"$1\" = --version ] && echo '{version}' || echo \"$*\"\n");
        std::fs::write(&fake, script).unwrap();
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        let argv = vec![
            fake.to_string_lossy().into_owned(),
            "--prompt".into(),
            "it's here".into(),
        ];
        let mut env = Default::default();
        let argv =
            acp_agents::hand_over(agent, argv, handed, fixture.path(), "s", &mut env).unwrap();
        let output = std::process::Command::new(&argv[0])
            .args(&argv[1..])
            .output()
            .unwrap();
        assert_eq!(String::from_utf8_lossy(&output.stdout), expected);
    }
}
