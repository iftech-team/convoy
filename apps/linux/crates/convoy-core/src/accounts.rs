//! Port of `accounts.cjs`: isolated provider homes.
//!
//! A session bound to a profile gets its own `CLAUDE_CONFIG_DIR` / `CODEX_HOME`
//! named by the SHA-256 of the profile id (the system login gets neither), and loses any API-key variables so
//! the profile's own sign-in is the only credential in play. A session that has
//! already run keeps the home recorded at launch, even if the root moves.

use crate::hash::sha256_hex;
use crate::provider::launch::agent_environment;
use crate::workspace::model::{Agent, Profile, Session};
use crate::{bail, Result};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

const KEY_VARIABLES: [&str; 4] = [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "OPENAI_API_KEY",
    "CODEX_API_KEY",
];

#[derive(Debug, Clone)]
pub struct Account {
    pub home: PathBuf,
    pub env: BTreeMap<String, String>,
}

pub fn home_key(agent: Agent) -> &'static str {
    match agent {
        Agent::Claude => "CLAUDE_CONFIG_DIR",
        Agent::Codex => "CODEX_HOME",
        Agent::Acp => "",
    }
}

pub fn account_environment(
    session: &Session,
    profiles: &[Profile],
    root: &Path,
    source: &BTreeMap<String, String>,
) -> Result<Account> {
    // An ACP agent signs in its own way, wherever it keeps that; Convoy has
    // no home or profile to give it.
    if session.agent == Agent::Acp {
        if session
            .profile_id
            .as_deref()
            .is_some_and(|id| !id.is_empty())
        {
            bail!("Accounts are not available for this agent.")
        }
        return Ok(Account {
            home: default_home_root(source),
            env: agent_environment(source),
        });
    }
    let key = home_key(session.agent);
    let profile = match session.profile_id.as_deref().filter(|id| !id.is_empty()) {
        None => None,
        Some(id) => {
            let found = profiles
                .iter()
                .find(|profile| profile.id == id && profile.agent == session.agent);
            if found.is_none() {
                bail!("Session account profile is missing.")
            }
            found
        }
    };
    let home = match session.agent_home.clone() {
        Some(home) => home,
        None => match profile {
            Some(profile) => root.join(sha256_hex(&profile.id)),
            None => {
                let fallback = source
                    .get(key)
                    .cloned()
                    .filter(|value| !value.is_empty())
                    .map(PathBuf::from)
                    .unwrap_or_else(|| {
                        default_home_root(source).join(match session.agent {
                            Agent::Claude => ".claude",
                            Agent::Codex | Agent::Acp => ".codex",
                        })
                    });
                resolve(&fallback)
            }
        },
    };
    let mut env = agent_environment(source);
    // The system login is left to find its own home, as the macOS app does:
    // Claude Code names its Keychain entry after CLAUDE_CONFIG_DIR when the
    // variable is set, so pointing it at the default ~/.claude reads a
    // different entry and asks for a login the terminal never needed. Only a
    // managed or custom home is named; one the user exported stays as it is.
    let standard = default_home_root(source).join(match session.agent {
        Agent::Claude => ".claude",
        Agent::Codex | Agent::Acp => ".codex",
    });
    if profile.is_some() || home != standard || source.contains_key(key) {
        env.insert(key.to_string(), home.to_string_lossy().into_owned());
    }
    if profile.is_some() {
        for name in KEY_VARIABLES {
            env.remove(name);
        }
    }
    // A provider account runs Claude Code on that provider's models.
    if let Some((profile, provider)) =
        profile.and_then(|profile| Some((profile, profile.provider.as_deref()?)))
    {
        env.extend(crate::provider::api::environment(
            provider,
            root,
            &profile.id,
        )?);
    }
    Ok(Account { home, env })
}

/// Where `~/.claude` and `~/.codex` sit when no profile is bound. The
/// variable differs by platform, and the caller's environment wins over this
/// process's so a test can state it.
fn default_home_root(source: &BTreeMap<String, String>) -> PathBuf {
    let name = if crate::Platform::current().is_windows() {
        "USERPROFILE"
    } else {
        "HOME"
    };
    source
        .get(name)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| crate::storage::home(crate::Platform::current()))
}

/// `path.resolve()` — relative values are taken against the working directory.
fn resolve(path: &Path) -> PathBuf {
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("/"))
            .join(path)
    }
}
