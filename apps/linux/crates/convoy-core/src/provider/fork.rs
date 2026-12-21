//! Forking a conversation: a copy of what the agent saved, under a new id, so
//! a new session resumes from the same point while the original goes on as
//! it was.
//!
//! Claude keeps `<id>.jsonl` and a `<id>/` folder (subagents, tool results)
//! in its project folder; Codex a `rollout-<time>-<id>.jsonl`. The id is
//! written inside them too (`sessionId`, `session_id`, `thread_id`), so the
//! copy has every mention of the old id replaced by the new one. A file being
//! written is copied up to its last whole line.

use crate::provider::sweep::conversation_files;
use crate::workspace::model::Agent;
use crate::{bail, ensure, Result};
use std::fs;
use std::path::{Path, PathBuf};

/// Copies the conversation `from` saved under `home` to the conversation
/// `to`. Returns the files written. Nothing is written over: a fork whose
/// copy exists already is refused.
pub fn fork_conversation(agent: Agent, home: &Path, from: &str, to: &str) -> Result<Vec<PathBuf>> {
    ensure!(
        crate::patterns::is_uuid(from) && crate::patterns::is_uuid(to) && from != to,
        "This conversation cannot be copied."
    );
    let sources = conversation_files(agent, home, from);
    // Claude's copy in a worktree's folder may be the one that grew; the
    // largest transcript is the conversation as it stands.
    let transcript = sources
        .iter()
        .filter(|file| file.extension().is_some_and(|ext| ext == "jsonl") && file.is_file())
        .max_by_key(|file| fs::metadata(file).map(|meta| meta.len()).unwrap_or(0))
        .cloned();
    let Some(transcript) = transcript else {
        bail!("Nothing was saved for this conversation yet, so there is nothing to fork. Send a message first.")
    };
    let Some(name) = transcript.file_name().and_then(|name| name.to_str()) else {
        bail!("This conversation cannot be copied.")
    };
    let folder = transcript.parent().unwrap_or(home);
    let target = folder.join(name.replace(from, to));
    ensure!(
        !target.exists(),
        "A copy of this conversation exists already."
    );

    let mut written = Vec::new();
    let result = (|| -> Result<()> {
        write_renamed(&transcript, &target, from, to)?;
        written.push(target.clone());
        // Claude's folder of the same name, beside the transcript.
        if agent == Agent::Claude {
            let beside = folder.join(from);
            if beside.is_dir() {
                let into = folder.join(to);
                copy_renamed(&beside, &into, from, to)?;
                written.push(into);
            }
        }
        Ok(())
    })();
    if let Err(error) = result {
        // A half-made copy is taken back, so a retry starts clean.
        for path in &written {
            let _ = if path.is_dir() {
                fs::remove_dir_all(path)
            } else {
                fs::remove_file(path)
            };
        }
        return Err(error);
    }
    Ok(written)
}

/// The text with the old id replaced, cut after its last whole line: a line
/// still being written would end the copy in broken JSON.
fn renamed(bytes: &[u8], from: &str, to: &str) -> Vec<u8> {
    let whole = match bytes.iter().rposition(|byte| *byte == b'\n') {
        Some(end) => &bytes[..=end],
        None => bytes,
    };
    String::from_utf8_lossy(whole)
        .replace(from, to)
        .into_bytes()
}

fn write_renamed(from_file: &Path, to_file: &Path, from: &str, to: &str) -> Result<()> {
    let bytes = fs::read(from_file)?;
    let text = if is_text(from_file) {
        renamed(&bytes, from, to)
    } else {
        bytes
    };
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(to_file)?;
    std::io::Write::write_all(&mut file, &text)?;
    Ok(())
}

fn is_text(file: &Path) -> bool {
    file.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| matches!(ext, "jsonl" | "json" | "txt" | "md"))
}

fn copy_renamed(from_dir: &Path, to_dir: &Path, from: &str, to: &str) -> Result<()> {
    fs::create_dir_all(to_dir)?;
    for entry in fs::read_dir(from_dir)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let name = entry.file_name().to_string_lossy().replace(from, to);
        let destination = to_dir.join(name);
        if kind.is_dir() {
            copy_renamed(&entry.path(), &destination, from, to)?;
        } else if kind.is_file() {
            write_renamed(&entry.path(), &destination, from, to)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const OLD: &str = "3926fda8-e9ef-4264-b8fd-3410fdf52352";
    const NEW: &str = "7d1c2b9e-1111-4222-8333-944455556666";

    fn home(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("convoy-fork-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        root
    }

    #[test]
    fn a_claude_conversation_is_copied_with_its_folder_under_the_new_id() {
        let root = home("claude");
        let project = root.join("projects/-work-app");
        fs::create_dir_all(project.join(OLD).join("subagents")).unwrap();
        fs::write(
            project.join(format!("{OLD}.jsonl")),
            format!("{{\"sessionId\":\"{OLD}\",\"n\":1}}\n{{\"sessionId\":\"{OLD}\",\"n\":2}}\n{{\"sessionId\":\"{OLD}\",\"n\""),
        )
        .unwrap();
        fs::write(
            project.join(OLD).join("subagents/agent-1.jsonl"),
            format!("{{\"sessionId\":\"{OLD}\"}}\n"),
        )
        .unwrap();

        let written = fork_conversation(Agent::Claude, &root, OLD, NEW).unwrap();
        assert_eq!(written.len(), 2);
        let copy = fs::read_to_string(project.join(format!("{NEW}.jsonl"))).unwrap();
        assert_eq!(
            copy.lines().count(),
            2,
            "the line being written is left out"
        );
        assert!(!copy.contains(OLD) && copy.contains(NEW));
        let agent = fs::read_to_string(project.join(NEW).join("subagents/agent-1.jsonl")).unwrap();
        assert!(agent.contains(NEW) && !agent.contains(OLD));
        // The original is as it was.
        assert!(fs::read_to_string(project.join(format!("{OLD}.jsonl")))
            .unwrap()
            .contains(OLD));
        // A second fork to the same id is refused rather than written over.
        assert!(fork_conversation(Agent::Claude, &root, OLD, NEW).is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_codex_rollout_is_copied_beside_itself_under_the_new_id() {
        let root = home("codex");
        let day = root.join("sessions/2026/11/11");
        fs::create_dir_all(&day).unwrap();
        let name = format!("rollout-2026-11-11T13-33-58-{OLD}.jsonl");
        fs::write(day.join(&name), format!("{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"{OLD}\",\"session_id\":\"{OLD}\"}}}}\n")).unwrap();

        fork_conversation(Agent::Codex, &root, OLD, NEW).unwrap();
        let copy = fs::read_to_string(day.join(name.replace(OLD, NEW))).unwrap();
        assert!(copy.contains(&format!("\"id\":\"{NEW}\"")) && !copy.contains(OLD));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn nothing_saved_yet_says_so() {
        let root = home("none");
        let error = fork_conversation(Agent::Claude, &root, OLD, NEW)
            .unwrap_err()
            .to_string();
        assert!(error.contains("nothing to fork"), "{error}");
        assert!(fork_conversation(Agent::Claude, &root, "not-a-uuid", NEW).is_err());
    }
}
