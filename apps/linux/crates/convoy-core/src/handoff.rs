//! Handing a session over to another agent: Claude ran out of its limit,
//! Codex is better at this part, or a second opinion is wanted with the
//! work in hand. The new session works in the same folder and on the same
//! branch, takes over the session's task, and starts with a brief: what
//! was asked, what was said and done (newest kept when the budget runs
//! out), and what the folder holds that is not committed.
//!
//! The old session is kept as it was, archived, so its conversation can
//! still be read; it gives up its worktree, which the new one now owns.

use crate::chat::ChatEvent;
use crate::model::Session;
use crate::workspace::{NewSession, Workspace};
use crate::{ensure, ConvoyError, Result};

/// How much of the conversation a brief carries, in characters.
pub const BUDGET: usize = 16_000;
/// The longest one message, answer or tool output may be in the brief.
const ONE: usize = 2_000;

fn clip(text: &str, limit: usize) -> String {
    let text = text.trim();
    if text.chars().count() <= limit {
        return text.to_string();
    }
    let kept: String = text.chars().take(limit).collect();
    format!("{kept} […]")
}

/// The conversation as lines a person would write down, oldest first.
fn lines(events: &[ChatEvent]) -> Vec<String> {
    let mut out = Vec::new();
    for event in events {
        match event {
            ChatEvent::User { text, .. } if !text.trim().is_empty() => {
                out.push(format!("Person: {}", clip(text, ONE)))
            }
            ChatEvent::TextDone { text, .. } if !text.trim().is_empty() => {
                out.push(format!("Agent: {}", clip(text, ONE)))
            }
            ChatEvent::Tool { title, name, .. } => {
                let what = if title.trim().is_empty() { name } else { title };
                out.push(format!("  · {}", clip(what, 200)))
            }
            ChatEvent::FileChange { path, .. } => out.push(format!("  · Changed {path}")),
            ChatEvent::ToolResult {
                ok: false, output, ..
            } => out.push(format!("  · Failed: {}", clip(output, 300))),
            ChatEvent::Error { message } => out.push(format!("  · Error: {}", clip(message, 300))),
            _ => {}
        }
    }
    out
}

/// What the new agent is told first.
pub fn brief(from: &Session, events: &[ChatEvent], changes: &str, budget: usize) -> String {
    let all = lines(events);
    // The newest lines that fit; the first request is always kept.
    let first = all.iter().position(|line| line.starts_with("Person: "));
    let mut kept: Vec<&String> = Vec::new();
    let mut used = first.map(|index| all[index].len()).unwrap_or(0);
    for (index, line) in all.iter().enumerate().rev() {
        if Some(index) == first {
            continue;
        }
        if used + line.len() + 1 > budget {
            break;
        }
        used += line.len() + 1;
        kept.push(line);
    }
    kept.reverse();
    let dropped = all.len() - kept.len() - usize::from(first.is_some());
    let mut text = format!(
        "You are taking over work another agent ({agent}) did in this folder, in the session \"{title}\". \
Read what it did below, check the files themselves before you change them, and go on from where it stopped. \
Do not redo what is done, and do not undo it unless it is wrong.\n",
        agent = from.agent.label(),
        title = from.title,
    );
    if let Some(branch) = &from.branch {
        text.push_str(&format!("\nBranch: {branch}\n"));
    }
    if let Some(index) = first {
        text.push_str(&format!("\nWhat was asked first:\n{}\n", all[index]));
    }
    if !kept.is_empty() {
        text.push_str("\nThe conversation");
        if dropped > 0 {
            text.push_str(&format!(" (its {dropped} earliest lines left out)"));
        }
        text.push_str(":\n");
        for line in kept {
            text.push_str(line);
            text.push('\n');
        }
    } else if first.is_none() {
        text.push_str(
            "\nIts conversation could not be read. The folder's changes below are what it left.\n",
        );
    }
    // Kept as Git prints it: the leading space of ` M` says unstaged.
    let changes = changes.trim_start_matches(['\n', '\r']).trim_end();
    text.push_str("\nNot committed in the folder now:\n");
    text.push_str(if changes.trim().is_empty() {
        "nothing"
    } else {
        changes
    });
    text.push('\n');
    if let Some(notes) = from
        .notes
        .as_deref()
        .filter(|notes| !notes.trim().is_empty())
    {
        text.push_str(&format!(
            "\nThe person's notes on the session:\n{}\n",
            clip(notes, ONE)
        ));
    }
    text
}

/// The new session, in the old one's folder.
pub fn plan(
    workspace: &Workspace,
    id: &str,
    agent_key: &str,
    model: Option<String>,
) -> Result<NewSession> {
    let from = workspace.session(id)?;
    ensure!(
        from.review_of.is_none(),
        "A review session cannot be handed over."
    );
    ensure!(from.qa_of.is_none(), "A QA session cannot be handed over.");
    let (agent, acp_agent, profile) =
        crate::provider::api::resolve_key(&workspace.state().profiles, agent_key.trim())
            .map_err(|_| ConvoyError::message("Unknown agent."))?;
    ensure!(
        !(agent == from.agent && acp_agent == from.acp_agent && profile == from.profile_id),
        "The session already runs this agent."
    );
    let mut session = NewSession::new(from.project_id.clone(), agent, from.title.clone());
    session.acp_agent = acp_agent;
    session.profile_id = profile;
    session.model = model.unwrap_or_default();
    session.directory_of = Some(id.to_string());
    session.skills = from.skills.clone().unwrap_or_default();
    session.add_dirs = from.add_dirs.clone().unwrap_or_default();
    Ok(session)
}

/// Creates the new session with the brief as its first message, moves the
/// worktree and the task to it, and archives the old one. Returns the new
/// session's id.
pub fn switch(
    workspace: &mut Workspace,
    id: &str,
    mut new: NewSession,
    brief: String,
) -> Result<String> {
    new.prompt = brief;
    let before: Vec<String> = workspace
        .state()
        .sessions
        .iter()
        .map(|session| session.id.clone())
        .collect();
    workspace.add_session(new)?;
    let created = workspace
        .state()
        .sessions
        .iter()
        .rev()
        .find(|session| !before.contains(&session.id))
        .map(|session| session.id.clone())
        .ok_or_else(|| ConvoyError::message("Session not found."))?;
    let (old, fresh) = (id.to_string(), created.clone());
    workspace.update(move |state| {
        let from = state
            .sessions
            .iter_mut()
            .find(|session| session.id == old)
            .ok_or_else(|| ConvoyError::message("Session not found."))?;
        let owns = from.owns_worktree.take();
        let removed = from.worktree_removed;
        let task = from.task_id.take();
        let parent = from.parent_id.clone();
        let manager = from.manager;
        let pinned = from.pinned;
        let view = from.view.clone();
        from.archived = Some(true);
        from.pinned = Some(false);
        let to = state
            .sessions
            .iter_mut()
            .find(|session| session.id == fresh)
            .ok_or_else(|| ConvoyError::message("Session not found."))?;
        to.owns_worktree = owns;
        to.worktree_removed = removed;
        to.task_id = task.clone();
        to.parent_id = parent;
        to.manager = manager;
        to.pinned = pinned;
        // The brief is long: a chat shows it as one message, where a
        // terminal would paste it into the agent's prompt.
        to.view = view.or(Some("chat".into()));
        let agent = to.agent;
        let acp = to.acp_agent.clone();
        if let Some(task) = task {
            if let Some(task) = state.tasks.iter_mut().find(|item| item.id == task) {
                task.session_id = Some(fresh.clone());
                task.agent = agent;
                task.acp_agent = acp;
            }
        }
        // Reviews of the old session now read the new one's work.
        for session in state.sessions.iter_mut() {
            if session.review_of.as_deref() == Some(old.as_str()) && session.archived != Some(true)
            {
                session.review_of = Some(fresh.clone());
            }
        }
        Ok(())
    })?;
    let label = workspace.session(&created)?.agent.label().to_string();
    workspace.record(
        crate::model::ActivityKind::Started,
        &created,
        &format!("Took over from another session, now {label}"),
    )?;
    Ok(created)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chat::ChatEvent;

    fn session() -> Session {
        serde_json::from_value(serde_json::json!({
            "id": "s", "projectID": "p", "agent": "claude", "title": "Fix login", "prompt": "",
            "providerID": "x", "started": true, "branch": "convoy/fix-login",
        }))
        .unwrap()
    }

    #[test]
    fn keeps_the_first_request_and_the_newest_lines() {
        let mut events = vec![ChatEvent::User {
            id: "1".into(),
            text: "Fix the login race.".into(),
        }];
        for n in 0..400 {
            events.push(ChatEvent::TextDone {
                id: format!("a{n}"),
                text: format!("Answer number {n} with some words in it."),
            });
        }
        events.push(ChatEvent::FileChange {
            id: "f".into(),
            path: "src/auth.rs".into(),
            diff: String::new(),
        });
        let text = brief(&session(), &events, " M src/auth.rs", 4_000);
        assert!(text.contains("Claude"));
        assert!(text.contains("What was asked first:\nPerson: Fix the login race."));
        assert!(text.contains("Answer number 399"));
        assert!(!text.contains("Answer number 1 "));
        assert!(text.contains("earliest lines left out"));
        assert!(text.contains("  · Changed src/auth.rs"));
        assert!(text.contains("Not committed in the folder now:\n M src/auth.rs"));
        assert!(text.contains("Branch: convoy/fix-login"));
        assert!(text.len() < 6_000);
    }

    #[test]
    fn says_so_when_the_conversation_is_unreadable() {
        let text = brief(&session(), &[], "", BUDGET);
        assert!(text.contains("could not be read"));
        assert!(text.contains("Not committed in the folder now:\nnothing"));
    }
}
