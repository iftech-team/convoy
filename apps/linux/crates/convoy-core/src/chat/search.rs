//! Searching what was said in sessions: the messages a person typed and the
//! agent's replies, read from each agent's own transcript (Convoy's record
//! for an ACP agent).
//!
//! A transcript is first checked as raw text, which is fast, and only one
//! that contains the words is read as a conversation. Tool output, thinking
//! and the agents' own wrappers are not searched: a hit is something said.

use super::event::ChatEvent;
use super::history::{self, Source};
use crate::workspace::model::Agent;
use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;

/// The most transcript read per session in the quick check: the newest part
/// of a very long one.
const CHECK_LIMIT: u64 = 64 * 1024 * 1024;
/// Characters shown either side of a match.
const AROUND: usize = 70;

/// One session that mentions the words.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Hit {
    pub session_id: String,
    /// `you` or `agent`: who said the first match shown.
    pub said_by: &'static str,
    /// The text around the first match, on one line.
    pub snippet: String,
    /// Where the match starts and ends in `snippet`, in characters.
    pub start: usize,
    pub end: usize,
    /// Messages that mention it.
    pub messages: usize,
}

/// The transcript file of a source, if one was written.
fn file_of(source: &Source, rollouts: &HashMap<String, PathBuf>) -> Option<PathBuf> {
    match source.agent {
        Agent::Claude => history::claude_file(&source.home, &source.directory, &source.provider_id),
        Agent::Codex => rollouts.get(&source.provider_id.to_lowercase()).cloned(),
        Agent::Acp => {
            Some(history::acp_file(&source.home, &source.provider_id)).filter(|file| file.is_file())
        }
    }
}

/// Every Codex rollout under the homes, by thread id: found once for the
/// whole search rather than once a session.
fn rollouts(sources: &[(String, Source)]) -> HashMap<String, PathBuf> {
    let mut homes: Vec<&PathBuf> = sources
        .iter()
        .filter(|(_, source)| source.agent == Agent::Codex)
        .map(|(_, source)| &source.home)
        .collect();
    homes.sort();
    homes.dedup();
    let mut found = HashMap::new();
    for home in homes {
        let mut files = Vec::new();
        crate::provider::sweep::rollouts(&home.join("sessions"), 0, &mut files);
        for file in files {
            let name = file
                .file_name()
                .map(|name| name.to_string_lossy().to_lowercase())
                .unwrap_or_default();
            if let Some(stem) = name.strip_suffix(".jsonl") {
                // `rollout-<time>-<uuid>`: the id is the last 36 characters.
                if stem.len() >= 36 {
                    found
                        .entry(stem[stem.len() - 36..].to_string())
                        .or_insert(file);
                }
            }
        }
    }
    found
}

/// Whether the file's text holds the words, ignoring case: a pattern made
/// once for the search and matched on the raw bytes, without a copy. Read
/// whole up to [`CHECK_LIMIT`], its end beyond that.
fn mentions(file: &PathBuf, pattern: &regex::bytes::Regex, raw: &mut Vec<u8>) -> bool {
    use std::io::{Read, Seek, SeekFrom};
    let Ok(mut handle) = fs::File::open(file) else {
        return false;
    };
    let length = handle.metadata().map(|meta| meta.len()).unwrap_or(0);
    if length > CHECK_LIMIT && handle.seek(SeekFrom::Start(length - CHECK_LIMIT)).is_err() {
        return false;
    }
    raw.clear();
    if handle.take(CHECK_LIMIT).read_to_end(raw).is_err() {
        return false;
    }
    pattern.is_match(raw)
}

/// The words as a pattern: case ignored, any run of spaces between them
/// matching any run of white space, or a line break as JSON writes it.
fn pattern(needle: &str) -> Option<regex::bytes::Regex> {
    let words: Vec<String> = needle.split(' ').map(regex::escape).collect();
    regex::bytes::RegexBuilder::new(&words.join(r"(?:\s|\\[nrt])+"))
        .case_insensitive(true)
        .unicode(true)
        .build()
        .ok()
}

/// The text around the first match, cut at word edges, with where the match
/// sits in it.
fn snippet(text: &str, needle: &str) -> Option<(String, usize, usize)> {
    let flat: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let lower = flat.to_lowercase();
    // Lowercasing can change a character's length; positions are found in
    // characters so they stay right for the window.
    let at_byte = lower.find(needle)?;
    let chars: Vec<char> = flat.chars().collect();
    let at = lower[..at_byte].chars().count();
    let length = needle.chars().count();
    let mut from = at.saturating_sub(AROUND);
    let mut to = (at + length + AROUND).min(chars.len());
    while from > 0 && from < at && !chars[from - 1].is_whitespace() {
        from += 1;
    }
    while to < chars.len() && to > at + length && !chars[to].is_whitespace() {
        to -= 1;
    }
    let lead = if from > 0 { "…" } else { "" };
    let tail = if to < chars.len() { "…" } else { "" };
    let body: String = chars[from..to].iter().collect();
    let start = lead.chars().count() + (at - from);
    Some((format!("{lead}{body}{tail}"), start, start + length))
}

/// The sessions whose conversation mentions `query`, most matching messages
/// first, at most `limit`. A query shorter than two characters finds nothing.
pub fn search(sources: &[(String, Source)], query: &str, limit: usize) -> Vec<Hit> {
    let needle = query
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    if needle.chars().count() < 2 {
        return Vec::new();
    }
    let Some(pattern) = pattern(&needle) else {
        return Vec::new();
    };
    let rollouts = rollouts(sources);
    let mut raw = Vec::new();
    let mut hits = Vec::new();
    for (session_id, source) in sources {
        let Some(file) = file_of(source, &rollouts) else {
            continue;
        };
        if !mentions(&file, &pattern, &mut raw) {
            continue;
        }
        // Claude's and Convoy's records stand alone: only the lines with the
        // words are read, from what the check already holds. A rollout is
        // read whole, as its format is told from all of it.
        let matching = || {
            raw.split(|byte| *byte == b'\n')
                .filter(|line| pattern.is_match(line))
                .filter_map(|line| serde_json::from_slice::<serde_json::Value>(line).ok())
                .collect::<Vec<_>>()
        };
        let events = match source.agent {
            Agent::Claude => history::claude_records(matching()),
            Agent::Codex => history::codex_events(&file),
            Agent::Acp => matching()
                .into_iter()
                .filter_map(|record| serde_json::from_value(record).ok())
                .collect(),
        };
        let mut first = None;
        let mut messages = 0;
        for event in events.iter().rev() {
            let (said_by, text) = match event {
                ChatEvent::User { text, .. } => ("you", text),
                ChatEvent::TextDone { text, .. } => ("agent", text),
                _ => continue,
            };
            let flat = text
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .to_lowercase();
            if flat.contains(&needle) {
                messages += 1;
                // The newest mention is the one shown.
                if first.is_none() {
                    first = snippet(text, &needle).map(|found| (said_by, found));
                }
            }
        }
        if let Some((said_by, (snippet, start, end))) = first {
            hits.push(Hit {
                session_id: session_id.clone(),
                said_by,
                snippet,
                start,
                end,
                messages,
            });
        }
    }
    hits.sort_by_key(|hit| std::cmp::Reverse(hit.messages));
    hits.truncate(limit);
    hits
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_snippet_is_cut_at_words_and_marks_the_match() {
        let text = format!(
            "{} the flaky Parser test fails on CI {}",
            "word ".repeat(30),
            "more ".repeat(30)
        );
        let (shown, start, end) = snippet(&text, "parser test").unwrap();
        assert!(shown.starts_with('…') && shown.ends_with('…'));
        let marked: String = shown.chars().skip(start).take(end - start).collect();
        assert_eq!(marked, "Parser test");
        assert!(!shown.contains("  "));
        assert_eq!(
            snippet("short one", "short").unwrap(),
            ("short one".to_string(), 0, 5)
        );
    }

    #[test]
    fn sessions_are_found_by_what_was_said_not_by_tool_output() {
        let root = std::env::temp_dir().join(format!("convoy-search-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let folder = root.join("acp");
        history::record(
            &folder,
            "one",
            &[
                ChatEvent::User {
                    id: "u1".into(),
                    text: "Why does the parser hang?".into(),
                },
                ChatEvent::TextDone {
                    id: "a1".into(),
                    text: "The PARSER loops on a blank line.".into(),
                },
            ],
        )
        .unwrap();
        history::record(
            &folder,
            "two",
            &[ChatEvent::User {
                id: "u2".into(),
                text: "Tidy the login page".into(),
            }],
        )
        .unwrap();
        let source = |id: &str| Source {
            agent: Agent::Acp,
            home: folder.clone(),
            directory: root.clone(),
            provider_id: id.into(),
        };
        let sources = vec![
            ("s1".to_string(), source("one")),
            ("s2".to_string(), source("two")),
            ("s3".to_string(), source("missing")),
        ];
        let hits = search(&sources, "  Parser ", 10);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].session_id, "s1");
        assert_eq!(hits[0].messages, 2);
        assert_eq!(hits[0].said_by, "agent", "the newest mention is shown");
        assert!(
            search(&sources, "p", 10).is_empty(),
            "one letter finds nothing"
        );
        assert_eq!(search(&sources, "login", 10)[0].session_id, "s2");
        let _ = fs::remove_dir_all(&root);
    }
}
