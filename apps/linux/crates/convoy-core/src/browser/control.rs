//! Who drives the browser: an agent at work keeps the user's clicks and typing
//! out, and the user can take it over at any moment, which stops every agent.
//!
//! Each session's MCP server is a process of its own, so this is kept in two
//! files beside the profile. The user's is apart from the agents', so an
//! agent's call can never overwrite the user taking over. It keeps agents that
//! use their tools in line; it is no wall against a program that opens
//! Chrome's port itself.

use crate::helpers::now_ms;
use crate::usage::prices::write_atomic;
use crate::{ensure, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::Path;
use std::time::{Duration, Instant};

/// How long the user is kept out while a call runs, at the most: an agent
/// that was killed never says it is done.
pub const CALLING: Duration = Duration::from_secs(300);
/// And after a call, while the agent thinks about the next.
pub const THINKING: Duration = Duration::from_secs(60);
/// Shorter than any agent's own limit on a tool call.
const WAIT: Duration = Duration::from_secs(30);

pub const TOOL: &str = "browser_control";
const TAKEN: &str = "The user has taken control of the browser, so this was not done. Do not reach the browser another way. Call browser_control with action \"wait\", do something else meanwhile, or end your turn and say what you are waiting for.";
const HANDED: &str = "The browser is handed over to the user, so this was not done. Call browser_control with action \"wait\", or \"take\" once the user has told you they are done.";

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "holder", rename_all = "snake_case")]
pub enum Control {
    Free,
    /// The agent of this session is at work; the user is kept out.
    Agent {
        session: String,
    },
    /// The agents are kept out: the user took over, or the agent of `session`
    /// handed over, asking for what `message` says.
    User {
        session: Option<String>,
        message: Option<String>,
    },
}

#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
struct Held {
    session: Option<String>,
    message: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct Working {
    session: String,
    until: u64,
}

fn working(profile: &Path) -> Option<Working> {
    let text = std::fs::read(profile.with_extension("agent")).ok()?;
    serde_json::from_slice(&text).ok()
}

pub fn read(profile: &Path) -> Control {
    if let Ok(text) = std::fs::read(profile.with_extension("user")) {
        // Unreadable is still taken: the agents stay out.
        let held: Held = serde_json::from_slice(&text).unwrap_or_default();
        return Control::User {
            session: held.session,
            message: held.message,
        };
    }
    let now = now_ms();
    // A clock set back must not keep the user out for longer.
    let limit = now + CALLING.as_millis() as u64;
    match working(profile) {
        Some(work) if work.until > now && work.until <= limit => Control::Agent {
            session: work.session,
        },
        _ => Control::Free,
    }
}

fn hold(profile: &Path, held: &Held) -> Result<()> {
    write_atomic(
        &profile.with_extension("user"),
        &serde_json::to_vec(held).unwrap_or_default(),
    )
}

/// The user takes the browser over.
pub fn take(profile: &Path) -> Result<()> {
    hold(profile, &Held::default())
}

/// The user lets the agents go on.
pub fn give_back(profile: &Path) -> Result<()> {
    match std::fs::remove_file(profile.with_extension("user")) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.into()),
        _ => Ok(()),
    }
}

/// Keeps the user out for `time` from now, for the agent of `session`.
pub fn work(profile: &Path, session: &str, time: Duration) {
    let work = Working {
        session: session.into(),
        until: now_ms() + time.as_millis() as u64,
    };
    let body = serde_json::to_vec(&work).unwrap_or_default();
    // Not worth failing the agent's call for.
    if let Err(error) = write_atomic(&profile.with_extension("agent"), &body) {
        eprintln!("convoy: the browser could not be kept for the agent: {error}");
    }
}

/// Lets the user in again, unless another session's agent is at work.
pub fn rest(profile: &Path, session: &str) {
    if working(profile).is_some_and(|work| work.session == session) {
        let _ = std::fs::remove_file(profile.with_extension("agent"));
    }
}

/// Refuses an agent's call while the user drives.
pub fn allowed(profile: &Path, session: &str) -> Result<()> {
    if let Control::User { session: from, .. } = read(profile) {
        ensure!(from.as_deref() != Some(session), "{HANDED}");
        ensure!(false, "{TAKEN}");
    }
    Ok(())
}

/// The tool an agent decides this with, as `tools/list` describes it.
pub fn tool() -> Value {
    json!({
        "name": TOOL,
        "description": "Decides who drives the browser, which the user sees beside this session. While you use the other browser tools, the user's clicks and typing are blocked. Actions: \
    \"hand_over\" gives the browser to the user for what only they can do (a sign-in, a CAPTCHA, a payment, a choice); say what in `message`, and tell them in your reply too. Your browser tools are refused until they give it back. \
    \"wait\" waits up to 30 seconds for the user to give it back; call it again, or end your turn. \
    \"take\" takes back what you handed over, once the user told you they are done, or blocks the user's input again after \"share\". It cannot take what the user took. \
    \"share\" lifts the block, so the user can click and type while you work, until \"take\". \
    \"release\" lifts the block now, when you are done with the browser; your next browser call sets it again.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["hand_over", "wait", "take", "share", "release"]},
                "message": {"type": "string", "description": "For hand_over: what the user should do, in their language."}
            },
            "required": ["action"]
        }
    })
}

/// Answers a call of that tool. `sharing` is whether this agent leaves the
/// user's input on while it works.
pub fn act(profile: &Path, session: &str, input: &Value, sharing: &mut bool) -> Result<String> {
    let now = read(profile);
    let mine = matches!(&now, Control::User { session: Some(from), .. } if from == session);
    let users = matches!(now, Control::User { .. });
    let answer = match input["action"].as_str().unwrap_or_default() {
        "hand_over" => {
            let message = input["message"].as_str().unwrap_or_default().trim();
            ensure!(
                !message.is_empty(),
                "Say in `message` what the user should do."
            );
            // What the user took stays theirs: it must not become the agent's
            // to take back.
            if users && !mine {
                return Ok("The user already has control of the browser.".into());
            }
            let held = Held {
                session: Some(session.into()),
                message: Some(message.chars().take(500).collect()),
            };
            hold(profile, &held)?;
            *sharing = false;
            rest(profile, session);
            "The user has the browser now. Tell them what to do: they see it with the browser button above this session. Then call \"wait\", or end your turn."
        }
        "wait" => {
            // ponytail: holds up this session's other messages meanwhile; a
            // thread of its own if an agent ever needs both.
            let started = Instant::now();
            while matches!(read(profile), Control::User { .. }) {
                if started.elapsed() > WAIT {
                    return Ok("The user still has control. Call \"wait\" again, or end your turn and say what you are waiting for.".into());
                }
                std::thread::sleep(Duration::from_millis(250));
            }
            "You can use the browser. The page may have changed: take a new snapshot first."
        }
        "take" => {
            if users {
                ensure!(mine, "{TAKEN}");
                give_back(profile)?;
            }
            *sharing = false;
            work(profile, session, THINKING);
            "You have the browser; the user's input is blocked. The page may have changed: take a new snapshot first."
        }
        "share" => {
            *sharing = true;
            rest(profile, session);
            "The user can click and type while you work, until you call \"take\"."
        }
        "release" => {
            rest(profile, session);
            "The user can use the browser. Your next browser call blocks their input again."
        }
        _ => {
            ensure!(
                false,
                "`action` is one of hand_over, wait, take, share, release."
            );
            ""
        }
    };
    Ok(answer.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn act_as(session: &str, profile: &Path, action: &str, sharing: &mut bool) -> Result<String> {
        let input = json!({"action": action, "message": "Sign in"});
        act(profile, session, &input, sharing)
    }

    #[test]
    fn an_agent_at_work_keeps_the_user_out_until_it_rests() {
        let folder = tempfile::tempdir().unwrap();
        let profile = folder.path().join("browser");
        assert_eq!(read(&profile), Control::Free);
        work(&profile, "a", THINKING);
        let at_work = Control::Agent {
            session: "a".into(),
        };
        assert_eq!(read(&profile), at_work);
        rest(&profile, "b");
        assert_eq!(read(&profile), at_work, "another session's agent");
        rest(&profile, "a");
        assert_eq!(read(&profile), Control::Free);
        work(&profile, "a", Duration::ZERO);
        assert_eq!(read(&profile), Control::Free, "its time is over");
        work(&profile, "a", CALLING * 2);
        assert_eq!(read(&profile), Control::Free, "the clock was set back");
    }

    #[test]
    fn no_agent_can_take_what_the_user_took() {
        let folder = tempfile::tempdir().unwrap();
        let profile = folder.path().join("browser");
        let mut sharing = false;
        work(&profile, "a", CALLING);
        take(&profile).unwrap();
        // The call under way ends and says it goes on.
        work(&profile, "a", THINKING);
        assert!(allowed(&profile, "a").is_err());
        assert!(act_as("a", &profile, "take", &mut sharing).is_err());
        // Nor by handing it over first.
        act_as("a", &profile, "hand_over", &mut sharing).unwrap();
        assert!(act_as("a", &profile, "take", &mut sharing).is_err());
        give_back(&profile).unwrap();
        give_back(&profile).unwrap();
        assert!(allowed(&profile, "a").is_ok());
    }

    #[test]
    fn an_agent_hands_over_and_only_it_takes_back() {
        let folder = tempfile::tempdir().unwrap();
        let profile = folder.path().join("browser");
        let mut sharing = true;
        work(&profile, "a", THINKING);
        act_as("a", &profile, "hand_over", &mut sharing).unwrap();
        assert!(!sharing);
        assert_eq!(
            serde_json::to_value(read(&profile)).unwrap(),
            json!({"holder": "user", "session": "a", "message": "Sign in"})
        );
        assert!(allowed(&profile, "a").is_err() && allowed(&profile, "b").is_err());
        assert!(act_as("b", &profile, "take", &mut sharing).is_err());
        act_as("a", &profile, "take", &mut sharing).unwrap();
        assert!(matches!(read(&profile), Control::Agent { .. }));
        act_as("a", &profile, "share", &mut sharing).unwrap();
        assert!(sharing);
        assert_eq!(read(&profile), Control::Free);
        assert!(act(&profile, "a", &json!({}), &mut sharing).is_err());
    }
}
