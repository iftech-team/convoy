//! Token counts of ACP agents, written down by Convoy itself.
//!
//! Claude Code and Codex keep transcripts with usage in them; an ACP agent
//! such as Antigravity keeps its conversations in its own binary format, if
//! at all. What it does say, at the end of each turn, is how many tokens the
//! turn took. Convoy appends that to `acp-usage/<agent id>.jsonl`, one line a
//! turn, and the scanner reads those files like any transcript.

use super::Tokens;
use crate::Result;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

/// One turn's usage.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Entry {
    /// Seconds since the epoch.
    pub at: i64,
    pub model: String,
    pub cwd: String,
    pub input: u64,
    pub output: u64,
    #[serde(rename = "cacheRead", default)]
    pub cache_read: u64,
    #[serde(rename = "cacheWrite", default)]
    pub cache_write: u64,
}

impl Entry {
    pub fn tokens(&self) -> Tokens {
        Tokens {
            input: self.input,
            output: self.output,
            cache_read: self.cache_read,
            cache_write: self.cache_write,
            cache_write_1h: 0,
            reasoning: 0,
            requests: 1,
        }
    }

    fn empty(&self) -> bool {
        self.input + self.output + self.cache_read + self.cache_write == 0
    }
}

/// The ledger file of one ACP agent.
pub fn file(folder: &Path, acp_id: &str) -> Option<PathBuf> {
    crate::provider::acp_agents::valid_id(acp_id).then(|| folder.join(format!("{acp_id}.jsonl")))
}

/// Adds a turn to the agent's ledger. A turn that reported no tokens is not
/// written: the agent did not say, which is not the same as nothing.
pub fn append(folder: &Path, acp_id: &str, entry: &Entry) -> Result<()> {
    if entry.empty() {
        return Ok(());
    }
    let Some(path) = file(folder, acp_id) else {
        crate::bail!("Not an agent id: {acp_id}")
    };
    fs::create_dir_all(folder)?;
    let mut line = serde_json::to_vec(entry)?;
    line.push(b'\n');
    // One write of a whole line, so a scan never reads half of it.
    fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)?
        .write_all(&line)?;
    Ok(())
}

/// Every agent's ledger in the folder.
pub fn files(folder: &Path) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(folder) else {
        return Vec::new();
    };
    let mut result: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|value| value == "jsonl"))
        .filter(|path| agent_of(path).is_some())
        .collect();
    result.sort();
    result
}

/// The ACP agent a ledger belongs to, from its name.
pub fn agent_of(path: &Path) -> Option<String> {
    let stem = path.file_stem()?.to_str()?;
    crate::provider::acp_agents::valid_id(stem).then(|| stem.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(input: u64) -> Entry {
        Entry {
            at: 1_800_000_000,
            model: "gemini-3-pro".into(),
            cwd: "/work".into(),
            input,
            output: 5,
            cache_read: 0,
            cache_write: 0,
        }
    }

    #[test]
    fn turns_are_appended_per_agent_and_found_again() {
        let folder = std::env::temp_dir().join(format!("convoy-ledger-{}", std::process::id()));
        let _ = fs::remove_dir_all(&folder);
        append(&folder, "antigravity", &entry(10)).unwrap();
        append(&folder, "antigravity", &entry(20)).unwrap();
        append(&folder, "opencode", &entry(1)).unwrap();
        let found = files(&folder);
        assert_eq!(found.len(), 2);
        assert_eq!(agent_of(&found[0]).as_deref(), Some("antigravity"));
        let text = fs::read_to_string(&found[0]).unwrap();
        assert_eq!(text.lines().count(), 2);
        let back: Entry = serde_json::from_str(text.lines().next().unwrap()).unwrap();
        assert_eq!(back, entry(10));
        let _ = fs::remove_dir_all(&folder);
    }

    #[test]
    fn a_turn_without_counts_and_a_bad_id_write_nothing() {
        let folder =
            std::env::temp_dir().join(format!("convoy-ledger-empty-{}", std::process::id()));
        let _ = fs::remove_dir_all(&folder);
        let mut nothing = entry(0);
        nothing.output = 0;
        append(&folder, "antigravity", &nothing).unwrap();
        assert!(files(&folder).is_empty());
        assert!(append(&folder, "../escape", &entry(1)).is_err());
        let _ = fs::remove_dir_all(&folder);
    }
}
