//! The agents Convoy reaches through the Agent Client Protocol: a few known
//! ones, and whatever the user adds in Settings. An agent here is only data —
//! the command that speaks ACP on stdio, and optionally the command for its
//! own terminal UI — so adding one needs no code.
//!
//! A session records the agent as [`Agent::Acp`] plus the id here; the window
//! names it `acp:<id>`.

use crate::workspace::model::{Agent, Settings};
use crate::{bail, ensure, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// How the window names an ACP agent: `acp:<id>`.
pub const KEY_PREFIX: &str = "acp:";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AcpAgentDef {
    /// Lowercase letters, digits and dashes.
    pub id: String,
    pub name: String,
    /// The program that speaks ACP, found through the login shell's PATH.
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    /// Extra variables, such as an API key the agent reads.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
    /// The agent's own terminal UI, for a terminal session; none makes it
    /// chat-only.
    #[serde(
        rename = "tuiCommand",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub tui_command: Option<String>,
    #[serde(rename = "tuiArgs", default, skip_serializing_if = "Vec::is_empty")]
    pub tui_args: Vec<String>,
    /// The flag its terminal UI takes a first prompt with; none drops the
    /// prompt there.
    #[serde(
        rename = "tuiPromptFlag",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub tui_prompt_flag: Option<String>,
    /// The flag its terminal UI reopens a conversation by id with, such as
    /// Antigravity's `--conversation`.
    #[serde(
        rename = "tuiResumeFlag",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub tui_resume_flag: Option<String>,
    /// The flag it continues its latest conversation with, used when the id
    /// was never learnt.
    #[serde(
        rename = "tuiContinueFlag",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub tui_continue_flag: Option<String>,
    /// What to run to sign in, in a terminal.
    #[serde(
        rename = "loginCommand",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub login_command: Option<String>,
    #[serde(
        rename = "installUrl",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub install_url: Option<String>,
    /// Its id in the ACP registry, when it came from there or matches an
    /// entry: the icon and updates come from that entry.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub registry: Option<String>,
    /// The registry version it was added at.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// A program Convoy downloads itself rather than finding on PATH.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binary: Option<crate::provider::acp_registry::BinaryInstall>,
    /// Shipped with Convoy, as opposed to added by the user.
    #[serde(default, skip_serializing)]
    pub builtin: bool,
}

impl AcpAgentDef {
    /// `acp:<id>`, the window's name for it.
    pub fn key(&self) -> String {
        format!("{KEY_PREFIX}{}", self.id)
    }

    /// The program checked for to say whether it is installed.
    pub fn executable(&self) -> &str {
        &self.command
    }

    pub fn has_terminal(&self) -> bool {
        self.tui_command
            .as_deref()
            .is_some_and(|c| !c.trim().is_empty())
    }
}

#[allow(clippy::too_many_arguments)]
fn builtin(
    registry: &str,
    id: &str,
    name: &str,
    command: &str,
    args: &[&str],
    tui: Option<(&str, Option<&str>)>,
    login: Option<&str>,
    install: &str,
) -> AcpAgentDef {
    AcpAgentDef {
        id: id.into(),
        name: name.into(),
        command: command.into(),
        args: args.iter().map(|arg| arg.to_string()).collect(),
        env: BTreeMap::new(),
        tui_command: tui.map(|(command, _)| command.to_string()),
        tui_args: Vec::new(),
        tui_prompt_flag: tui.and_then(|(_, flag)| flag.map(str::to_string)),
        tui_resume_flag: None,
        tui_continue_flag: None,
        login_command: login.map(str::to_string),
        install_url: Some(install.into()),
        registry: Some(registry.into()),
        version: None,
        binary: None,
        builtin: true,
    }
}

/// How a known agent's terminal UI reopens a conversation: the flag that
/// takes an id, and the one that continues the latest. By registry id, so an
/// agent added from the registry gets them too.
fn known_reopen(registry: &str) -> Option<(&'static str, &'static str)> {
    match registry {
        "antigravity-acp" => Some(("--conversation", "--continue")),
        "opencode" => Some(("--session", "--continue")),
        _ => None,
    }
}

/// Fills in the reopen flags of a known agent that does not set its own.
fn with_reopen(mut agent: AcpAgentDef) -> AcpAgentDef {
    if let Some((by_id, latest)) = agent.registry.as_deref().and_then(known_reopen) {
        agent
            .tui_resume_flag
            .get_or_insert_with(|| by_id.to_string());
        agent
            .tui_continue_flag
            .get_or_insert_with(|| latest.to_string());
    }
    agent
}

/// The agents Convoy knows without being told.
pub fn builtins() -> Vec<AcpAgentDef> {
    let agents = vec![
        builtin(
            "antigravity-acp",
            "antigravity",
            "Antigravity",
            "agy",
            &["acp"],
            Some(("agy", Some("--prompt-interactive"))),
            Some("agy login"),
            "https://antigravity.google/docs/cli",
        ),
        // opencode reaches DeepSeek, Kimi, Qwen, OpenRouter and the rest:
        // the provider and key are chosen in opencode itself.
        builtin(
            "opencode",
            "opencode",
            "opencode",
            "opencode",
            &["acp"],
            Some(("opencode", Some("--prompt"))),
            Some("opencode auth login"),
            "https://opencode.ai",
        ),
    ];
    agents.into_iter().map(with_reopen).collect()
}

/// Every agent the user can pick: the shipped ones, with the user's own
/// added — and replacing a shipped one that has the same id.
pub fn all(settings: &Settings) -> Vec<AcpAgentDef> {
    // A shipped agent gives way to the same agent added from the registry.
    let mut agents: Vec<AcpAgentDef> = builtins()
        .into_iter()
        .filter(|shipped| {
            !settings.acp_agents.iter().any(|own| {
                own.id != shipped.id && own.registry.is_some() && own.registry == shipped.registry
            })
        })
        .collect();
    for custom in &settings.acp_agents {
        let mut custom = custom.clone();
        custom.builtin = false;
        match agents.iter_mut().find(|known| known.id == custom.id) {
            Some(known) => *known = custom,
            None => agents.push(custom),
        }
    }
    agents.into_iter().map(with_reopen).collect()
}

/// The agent with this id, or the reason it cannot be used.
pub fn find(settings: &Settings, id: Option<&str>) -> Result<AcpAgentDef> {
    let Some(id) = id.filter(|id| !id.is_empty()) else {
        bail!("This session names no ACP agent.")
    };
    match all(settings).into_iter().find(|agent| agent.id == id) {
        Some(agent) => Ok(agent),
        None => {
            bail!("The agent \u{201c}{id}\u{201d} is no longer set up. Add it again in Settings.")
        }
    }
}

/// The agent and ACP id a window key names: `claude`, `codex` or
/// `acp:<id>`.
pub fn parse_key(value: &str) -> Option<(Agent, Option<String>)> {
    if let Some(id) = value.strip_prefix(KEY_PREFIX) {
        return valid_id(id).then(|| (Agent::Acp, Some(id.to_string())));
    }
    Agent::parse(value).map(|agent| (agent, None))
}

/// The window key for an agent and its ACP id.
pub fn key(agent: Agent, acp: Option<&str>) -> String {
    match (agent, acp) {
        (Agent::Acp, Some(id)) => format!("{KEY_PREFIX}{id}"),
        (agent, _) => agent.as_str().to_string(),
    }
}

pub fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 40
        && id.starts_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit())
        && id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

fn valid_env_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with(|c: char| c.is_ascii_digit())
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Checks an agent the user typed in, with the wording Settings shows.
pub fn validate(agent: &AcpAgentDef) -> Result<()> {
    ensure!(
        valid_id(&agent.id),
        "The id may only use lowercase letters, digits and dashes."
    );
    ensure!(
        !agent.name.trim().is_empty() && agent.name.chars().count() <= 60,
        "Give the agent a name of up to 60 characters."
    );
    ensure!(
        !agent.command.trim().is_empty() && agent.command.len() <= 300,
        "Give the command that starts the agent."
    );
    ensure!(
        agent.args.len() <= 40 && agent.tui_args.len() <= 40,
        "Too many arguments."
    );
    ensure!(
        agent.env.keys().all(|name| valid_env_name(name)),
        "Environment names may only use letters, digits and underscores."
    );
    ensure!(agent.env.len() <= 40, "Too many environment variables.");
    Ok(())
}

/// Which conversation a terminal reopens.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reopen<'a> {
    /// This one, by the agent's own id.
    Conversation(&'a str),
    /// Whichever the agent last had: the id was never learnt.
    Latest,
}

/// The terminal command for a session: the agent's own UI, with the first
/// prompt when its UI takes one, or reopening the conversation it had. An
/// agent with no way to reopen one starts afresh.
pub fn terminal_command(
    agent: &AcpAgentDef,
    prompt: Option<&str>,
    reopen: Option<Reopen<'_>>,
) -> Result<Vec<String>> {
    let Some(command) = agent
        .tui_command
        .as_deref()
        .filter(|c| !c.trim().is_empty())
    else {
        bail!(
            "{} has no terminal of its own. Open it as a chat.",
            agent.name
        )
    };
    let flag = |value: &Option<String>| value.clone().filter(|f| !f.trim().is_empty());
    let mut argv = vec![command.to_string()];
    argv.extend(agent.tui_args.iter().cloned());
    match reopen {
        Some(Reopen::Conversation(id)) if !id.is_empty() => {
            if let Some(by_id) = flag(&agent.tui_resume_flag) {
                argv.push(by_id);
                argv.push(id.to_string());
            } else if let Some(latest) = flag(&agent.tui_continue_flag) {
                argv.push(latest);
            }
        }
        Some(_) => {
            if let Some(latest) = flag(&agent.tui_continue_flag) {
                argv.push(latest);
            }
        }
        None => {
            if let (Some(flag), Some(prompt)) = (
                flag(&agent.tui_prompt_flag),
                prompt.filter(|p| !p.trim().is_empty()),
            ) {
                argv.push(flag);
                argv.push(prompt.to_string());
            }
        }
    }
    Ok(argv)
}

/// Runs opencode with a server of its own. Version 2 otherwise joins one shared
/// background server, which never sees the variables a session is started with.
/// Version 1 has no such flag, and no shared server either.
const OPENCODE_ALONE: &str = r#"case "$("$0" --version 2>/dev/null)" in 1.*) exec "$0" "$@";; esac; exec "$0" --standalone "$@""#;

/// What a session is given beside its command: Convoy's own server, the
/// browser, and what it is told.
#[derive(Debug, Clone, Copy, Default)]
pub struct Handed<'a> {
    pub own: Option<&'a crate::provider::mcp::SessionServer>,
    pub browser: Option<&'a crate::provider::mcp::LocalServer>,
    pub instructions: Option<&'a str>,
}

/// Whether [`hand_over`] knows how to reach this agent in a terminal. Any
/// other gets what a session is given in a chat only.
pub fn takes_in_terminal(agent: &AcpAgentDef) -> bool {
    match agent.registry.as_deref() {
        // A configuration the user gave this agent the same way is theirs.
        Some("opencode") => !agent.env.contains_key("OPENCODE_CONFIG_CONTENT"),
        Some("antigravity-acp") => true,
        _ => false,
    }
}

/// `argv` of a terminal, with `handed` given at its start: to opencode in a
/// variable, to Antigravity as a plugin in a folder of Convoy's. Files go under
/// `root`; neither agent's own configuration is touched.
pub fn hand_over(
    agent: &AcpAgentDef,
    mut argv: Vec<String>,
    handed: Handed<'_>,
    root: &std::path::Path,
    session_id: &str,
    env: &mut BTreeMap<String, String>,
) -> Result<Vec<String>> {
    use serde_json::{json, Map};
    let nothing = handed.own.is_none() && handed.browser.is_none() && handed.instructions.is_none();
    if nothing || !takes_in_terminal(agent) {
        return Ok(argv);
    }
    // They hold a session's secret or its task.
    let write = |file: &std::path::Path, text: &str| -> Result<()> {
        use std::io::Write;
        Ok(crate::fs::create_private(file)?.write_all(text.as_bytes())?)
    };
    let mut servers = Map::new();
    if agent.registry.as_deref() == Some("opencode") {
        // The variable is on a command line for a moment, so the secret is not
        // in it: opencode starts a server with its own environment. It takes
        // instructions from a server, and version 2 from nowhere else.
        if let Some(own) = handed.own {
            let mut command = vec![own.command.clone()];
            command.extend(own.args.iter().cloned());
            if let Some(text) = handed.instructions {
                std::fs::create_dir_all(root)?;
                let file = root.join(format!("{session_id}.opencode.md"));
                write(&file, text)?;
                command.push(file.to_string_lossy().into_owned());
            }
            let server = json!({
                "type": "local", "command": command, "enabled": true,
                "timeout": crate::peers::mcp::TOOL_TIMEOUT * 1000,
            });
            servers.insert(own.name.clone(), server);
        }
        if let Some(browser) = handed.browser {
            let command: Vec<_> = std::iter::once(&browser.command)
                .chain(&browser.args)
                .collect();
            let server = json!({ "type": "local", "command": command, "enabled": true });
            servers.insert(browser.name.clone(), server);
        }
        if servers.is_empty() {
            return Ok(argv);
        }
        let config = json!({ "mcp": servers });
        env.insert("OPENCODE_CONFIG_CONTENT".into(), config.to_string());
        argv.splice(0..0, ["sh", "-c", OPENCODE_ALONE].map(str::to_string));
        return Ok(argv);
    }
    if let Some(own) = handed.own {
        let env: BTreeMap<_, _> = own.env.iter().cloned().collect();
        let server = json!({ "command": own.command, "args": own.args, "env": env });
        servers.insert(own.name.clone(), server);
    }
    if let Some(browser) = handed.browser {
        let server = json!({ "command": browser.command, "args": browser.args });
        servers.insert(browser.name.clone(), server);
    }
    let folder = root.join(format!("{session_id}.antigravity"));
    let plugin = folder.join(".agents/plugins/convoy");
    std::fs::create_dir_all(plugin.join("rules"))?;
    let manifest = json!({
        "name": "convoy", "version": "1.0.0",
        "description": "What Convoy gives this session",
    });
    write(&plugin.join("plugin.json"), &manifest.to_string())?;
    let config = json!({ "mcpServers": servers }).to_string();
    write(&plugin.join("mcp_config.json"), &config)?;
    // Written when empty too: an earlier start may have left one.
    let rules = plugin.join("rules/AGENTS.md");
    write(&rules, handed.instructions.unwrap_or_default())?;
    let folder = folder.to_string_lossy().into_owned();
    argv.splice(1..1, ["--add-dir".to_string(), folder]);
    Ok(argv)
}

/// The conversation an agent's terminal UI last had in `directory`, for an
/// agent that writes it down. Antigravity keeps one per folder in
/// `~/.gemini/antigravity-cli/cache/last_conversations.json`.
pub fn last_conversation(
    agent: &AcpAgentDef,
    home: &std::path::Path,
    directory: &std::path::Path,
) -> Option<String> {
    if agent.registry.as_deref() != Some("antigravity-acp") {
        return None;
    }
    let file = home.join(".gemini/antigravity-cli/cache/last_conversations.json");
    let index: BTreeMap<String, String> =
        serde_json::from_str(&std::fs::read_to_string(file).ok()?).ok()?;
    let wanted = std::fs::canonicalize(directory).unwrap_or_else(|_| directory.to_path_buf());
    index.into_iter().find_map(|(folder, id)| {
        let folder = std::path::PathBuf::from(folder);
        let same = folder == directory
            || std::fs::canonicalize(&folder).is_ok_and(|folder| folder == wanted);
        (same && valid_conversation(&id)).then_some(id)
    })
}

/// An id safe to pass on a command line: what Antigravity's look like.
fn valid_conversation(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 100
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// The chat command: the program that speaks ACP.
pub fn chat_command(agent: &AcpAgentDef) -> Vec<String> {
    std::iter::once(agent.command.clone())
        .chain(agent.args.iter().cloned())
        .collect()
}

/// A command line run through the user's login shell, as every agent is,
/// with the agent's own variables set.
pub fn shell_spec(
    argv: &[String],
    agent_env: &BTreeMap<String, String>,
) -> crate::provider::launch::LaunchSpec {
    use crate::provider::launch::{quote, shell_command, LaunchSpec};
    let bindings: Vec<String> = agent_env
        .iter()
        .filter(|(name, _)| valid_env_name(name))
        .map(|(name, value)| quote(&format!("{name}={value}")))
        .collect();
    let command: Vec<String> = argv.iter().map(|arg| quote(arg)).collect();
    let (file, args) = shell_command(format!(
        "exec env {} {}",
        bindings.join(" "),
        command.join(" ")
    ));
    LaunchSpec { file, args }
}

/// Convoy's MCP servers in ACP's shape: HTTP servers with their headers, and
/// the one the agent starts itself.
pub fn mcp_servers(
    servers: &[crate::provider::mcp::McpServer],
    local: Option<&crate::provider::mcp::LocalServer>,
) -> Vec<serde_json::Value> {
    servers
        .iter()
        .map(|server| {
            let mut headers = vec![serde_json::json!({ "name": "Authorization", "value": format!("Bearer {}", server.token) })];
            if let Some(workspace) = &server.workspace {
                headers.push(serde_json::json!({
                    "name": crate::integrations::scopes::WORKSPACE_HEADER,
                    "value": workspace
                }));
            }
            serde_json::json!({ "type": "http", "name": server.name, "url": server.url, "headers": headers })
        })
        .chain(local.map(|server| {
            serde_json::json!({ "name": server.name, "command": server.command, "args": server.args, "env": [] })
        }))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_name_the_agent_and_its_id() {
        assert_eq!(parse_key("claude"), Some((Agent::Claude, None)));
        assert_eq!(
            parse_key("acp:opencode"),
            Some((Agent::Acp, Some("opencode".into())))
        );
        assert_eq!(parse_key("acp"), None, "an ACP agent needs its id");
        assert_eq!(parse_key("acp:Bad Id"), None);
        assert_eq!(key(Agent::Acp, Some("agy")), "acp:agy");
        assert_eq!(key(Agent::Codex, None), "codex");
    }

    #[test]
    fn a_users_agent_replaces_a_shipped_one_with_its_id() {
        let mut settings: Settings = serde_json::from_str("{}").unwrap();
        settings.acp_agents.push(AcpAgentDef {
            id: "opencode".into(),
            name: "My opencode".into(),
            command: "/opt/opencode".into(),
            args: vec!["acp".into()],
            env: BTreeMap::new(),
            tui_command: None,
            tui_args: Vec::new(),
            tui_prompt_flag: None,
            tui_resume_flag: None,
            tui_continue_flag: None,
            login_command: None,
            install_url: None,
            registry: None,
            version: None,
            binary: None,
            builtin: true,
        });
        let agents = all(&settings);
        assert_eq!(agents.len(), builtins().len());
        let opencode = find(&settings, Some("opencode")).unwrap();
        assert_eq!(opencode.name, "My opencode");
        assert!(!opencode.builtin);
        assert!(find(&settings, Some("missing")).is_err());
    }

    #[test]
    fn commands_carry_the_prompt_only_where_the_ui_takes_one() {
        let agents = builtins();
        let opencode = agents.iter().find(|a| a.id == "opencode").unwrap();
        assert_eq!(
            terminal_command(opencode, Some("hi"), None).unwrap(),
            vec!["opencode", "--prompt", "hi"]
        );
        let agy = agents.iter().find(|a| a.id == "antigravity").unwrap();
        assert_eq!(
            terminal_command(agy, Some("hi"), None).unwrap(),
            vec!["agy", "--prompt-interactive", "hi"]
        );
        assert_eq!(terminal_command(agy, None, None).unwrap(), vec!["agy"]);
        // Reopening never replays the first prompt.
        assert_eq!(
            terminal_command(agy, Some("hi"), Some(Reopen::Conversation("c-1"))).unwrap(),
            vec!["agy", "--conversation", "c-1"]
        );
        assert_eq!(
            terminal_command(agy, None, Some(Reopen::Latest)).unwrap(),
            vec!["agy", "--continue"]
        );
        assert_eq!(chat_command(agy), vec!["agy", "acp"]);
        let mut chat_only = agy.clone();
        chat_only.tui_command = None;
        assert!(terminal_command(&chat_only, None, None).is_err());
    }

    #[test]
    fn antigravitys_last_conversation_in_a_folder_is_found() {
        let root = std::env::temp_dir().join(format!("convoy-agy-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let work = root.join("work");
        std::fs::create_dir_all(&work).unwrap();
        let cache = root.join(".gemini/antigravity-cli/cache");
        std::fs::create_dir_all(&cache).unwrap();
        std::fs::write(
            cache.join("last_conversations.json"),
            serde_json::json!({ work.to_string_lossy(): "a7f0-22", "/elsewhere": "b1", root.join("bad").to_string_lossy(): "x; rm" }).to_string(),
        )
        .unwrap();
        let agents = builtins();
        let agy = agents.iter().find(|a| a.id == "antigravity").unwrap();
        assert_eq!(
            last_conversation(agy, &root, &work).as_deref(),
            Some("a7f0-22")
        );
        assert_eq!(last_conversation(agy, &root, &root.join("other")), None);
        assert_eq!(
            last_conversation(agy, &root, &root.join("bad")),
            None,
            "an unsafe id is not used"
        );
        let opencode = agents.iter().find(|a| a.id == "opencode").unwrap();
        assert_eq!(last_conversation(opencode, &root, &work), None);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn an_agent_added_from_the_registry_can_reopen_too() {
        let mut settings: Settings = serde_json::from_str("{}").unwrap();
        let mut added = builtins().remove(0);
        added.id = "agy-latest".into();
        added.tui_resume_flag = None;
        added.tui_continue_flag = None;
        settings.acp_agents.push(added);
        let found = find(&settings, Some("agy-latest")).unwrap();
        assert_eq!(found.tui_resume_flag.as_deref(), Some("--conversation"));
    }

    #[test]
    fn typed_in_agents_are_checked() {
        let mut agent = builtins().remove(0);
        assert!(validate(&agent).is_ok());
        agent.id = "Has Space".into();
        assert!(validate(&agent).is_err());
        agent.id = "ok".into();
        agent.env.insert("1BAD".into(), "x".into());
        assert!(validate(&agent).is_err());
    }
}
