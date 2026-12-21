//! Pull requests after they are opened: their checks, their review threads,
//! and whether the agent that wrote them has something to do.
//!
//! The model is the same for GitHub (`gh`) and GitLab (`glab`); each forge
//! has a parser of its own CLI's JSON, kept pure so it is tested on recorded
//! answers. [`fetch`] runs the CLIs, [`watch`] decides what a change means,
//! [`brief`] writes what the agent is told. Convoy never merges.

pub mod fetch;
pub mod github;
pub mod gitlab;
pub mod store;
pub mod watch;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Forge {
    GitHub,
    GitLab,
}

/// Where a request lives, read from its link.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PrRef {
    pub forge: Forge,
    pub host: String,
    /// `owner/name` on GitHub, the full project path on GitLab.
    pub repo: String,
    pub number: u64,
    pub url: String,
}

/// Reads a request's link: `https://github.com/o/r/pull/12`, a GitHub
/// Enterprise host of the same shape, or a GitLab
/// `https://host/group/sub/project/-/merge_requests/7`.
pub fn parse_url(url: &str) -> Option<PrRef> {
    let url = url.trim();
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))?;
    let rest = rest.split(['?', '#']).next()?.trim_end_matches('/');
    let (host, path) = rest.split_once('/')?;
    if host.is_empty() {
        return None;
    }
    if let Some((project, tail)) = path.split_once("/-/merge_requests/") {
        let number = tail.split('/').next()?.parse().ok()?;
        if project.is_empty() {
            return None;
        }
        return Some(PrRef {
            forge: Forge::GitLab,
            host: host.to_string(),
            repo: project.to_string(),
            number,
            url: url.to_string(),
        });
    }
    let parts: Vec<&str> = path.split('/').collect();
    if parts.len() >= 4 && parts[2] == "pull" && !parts[0].is_empty() && !parts[1].is_empty() {
        let number = parts[3].parse().ok()?;
        return Some(PrRef {
            forge: Forge::GitHub,
            host: host.to_string(),
            repo: format!("{}/{}", parts[0], parts[1]),
            number,
            url: url.to_string(),
        });
    }
    None
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CheckState {
    Pending,
    Passed,
    Failed,
    Skipped,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Check {
    pub name: String,
    pub state: CheckState,
    #[serde(default)]
    pub url: Option<String>,
    /// What the forge's CLI needs to read the job's log: a GitHub Actions
    /// job id, or a GitLab job id. None for checks whose log Convoy cannot
    /// read, such as an external status.
    #[serde(default)]
    pub job: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Thread {
    pub id: String,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub line: Option<u64>,
    pub author: String,
    /// The first comment, which opened the thread.
    pub body: String,
    /// Replies after it, each as `author: text`.
    #[serde(default)]
    pub replies: Vec<String>,
    #[serde(default)]
    pub url: Option<String>,
    pub resolved: bool,
    /// The lines it was left on have changed since.
    pub outdated: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PrState {
    Open,
    Merged,
    Closed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PullRequest {
    pub reference: PrRef,
    pub title: String,
    pub state: PrState,
    pub draft: bool,
    /// `approved`, `changes_requested`, `review_required`, or none.
    #[serde(default)]
    pub decision: Option<String>,
    pub conflicts: bool,
    /// The head commit the checks ran on.
    pub head: String,
    pub branch: String,
    pub base: String,
    pub checks: Vec<Check>,
    pub threads: Vec<Thread>,
}

/// One word for where a request stands, most urgent first.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Summary {
    Merged,
    Closed,
    ChecksFailed,
    Conflicts,
    ChangesRequested,
    Comments,
    Running,
    Ready,
    Open,
}

impl PullRequest {
    pub fn failed(&self) -> impl Iterator<Item = &Check> {
        self.checks
            .iter()
            .filter(|check| check.state == CheckState::Failed)
    }

    /// Threads someone still has to act on.
    pub fn open_threads(&self) -> impl Iterator<Item = &Thread> {
        self.threads
            .iter()
            .filter(|thread| !thread.resolved && !thread.outdated)
    }

    pub fn summary(&self) -> Summary {
        match self.state {
            PrState::Merged => return Summary::Merged,
            PrState::Closed => return Summary::Closed,
            PrState::Open => {}
        }
        if self.failed().next().is_some() {
            Summary::ChecksFailed
        } else if self.conflicts {
            Summary::Conflicts
        } else if self.decision.as_deref() == Some("changes_requested") {
            Summary::ChangesRequested
        } else if self.open_threads().next().is_some() {
            Summary::Comments
        } else if self
            .checks
            .iter()
            .any(|check| check.state == CheckState::Pending)
        {
            Summary::Running
        } else if self.decision.as_deref() == Some("approved") || self.decision.is_none() {
            Summary::Ready
        } else {
            Summary::Open
        }
    }
}

/// The last `lines` lines of a log, without colour codes.
pub fn tail(log: &str, lines: usize) -> String {
    let clean = crate::ansi::strip(log);
    let all: Vec<&str> = clean.lines().collect();
    let start = all.len().saturating_sub(lines);
    all[start..].join("\n")
}

/// What the agent is told: the failing checks with the end of their logs,
/// the review threads with where they were left, and how to answer. It
/// pushes to the same branch; a new request is never opened.
pub fn brief(pr: &PullRequest, logs: &[(String, String)], threads: &[Thread]) -> String {
    let mut text = format!(
        "The pull request {} (branch `{}`) needs more work.\n",
        pr.reference.url, pr.branch
    );
    let failed: Vec<&Check> = pr.failed().collect();
    if !failed.is_empty() {
        text.push_str("\n## Failing checks\n");
        for check in failed {
            text.push_str(&format!("\n### {}\n", check.name));
            match logs.iter().find(|(name, _)| name == &check.name) {
                Some((_, log)) if !log.trim().is_empty() => {
                    text.push_str("End of its log:\n\n```\n");
                    text.push_str(log.trim_end());
                    text.push_str("\n```\n");
                }
                _ => {
                    if let Some(url) = &check.url {
                        text.push_str(&format!("Its log is not readable here: {url}\n"));
                    }
                }
            }
        }
    }
    if pr.conflicts {
        text.push_str(&format!(
            "\n## Conflicts\n\nThe branch conflicts with `{}`. Merge or rebase `{}` into it and resolve the conflicts.\n",
            pr.base, pr.base
        ));
    }
    if pr.decision.as_deref() == Some("changes_requested") && threads.is_empty() {
        text.push_str("\n## Changes requested\n\nA reviewer asked for changes. Read the review on the pull request.\n");
    }
    if !threads.is_empty() {
        text.push_str("\n## Review comments\n");
        for thread in threads {
            let place = match (&thread.path, thread.line) {
                (Some(path), Some(line)) => format!("`{path}:{line}`"),
                (Some(path), None) => format!("`{path}`"),
                _ => "the pull request".to_string(),
            };
            text.push_str(&format!(
                "\n- On {place}, {}: {}\n",
                thread.author,
                thread.body.trim()
            ));
            for reply in &thread.replies {
                text.push_str(&format!("  - {}\n", reply.trim()));
            }
        }
    }
    text.push_str(&format!(
        "\nFix what is asked, run the project's tests, then commit and push to `{}` so the pull request updates. Do not open a new pull request, and do not merge.",
        pr.branch
    ));
    crate::json::head(&text, 24_000).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_request_links() {
        let github = parse_url("https://github.com/iftech-team/convoy/pull/42/files").unwrap();
        assert_eq!(github.forge, Forge::GitHub);
        assert_eq!(github.repo, "iftech-team/convoy");
        assert_eq!(github.number, 42);
        let lab =
            parse_url("https://gitlab.example.com/wallet/api-server/-/merge_requests/7#note_1")
                .unwrap();
        assert_eq!(lab.forge, Forge::GitLab);
        assert_eq!(lab.host, "gitlab.example.com");
        assert_eq!(lab.repo, "wallet/api-server");
        assert_eq!(lab.number, 7);
        assert!(parse_url("https://github.com/o/r/issues/3").is_none());
        assert!(parse_url("ftp://github.com/o/r/pull/3").is_none());
    }

    fn sample() -> PullRequest {
        PullRequest {
            reference: parse_url("https://github.com/o/r/pull/1").unwrap(),
            title: "Fix".into(),
            state: PrState::Open,
            draft: false,
            decision: None,
            conflicts: false,
            head: "abc".into(),
            branch: "fix/login".into(),
            base: "main".into(),
            checks: vec![
                Check {
                    name: "test".into(),
                    state: CheckState::Failed,
                    url: Some("u".into()),
                    job: Some("9".into()),
                },
                Check {
                    name: "lint".into(),
                    state: CheckState::Passed,
                    url: None,
                    job: None,
                },
            ],
            threads: vec![Thread {
                id: "t1".into(),
                path: Some("src/a.rs".into()),
                line: Some(3),
                author: "ana".into(),
                body: "Handle None here".into(),
                replies: vec!["bot: agreed".into()],
                url: None,
                resolved: false,
                outdated: false,
            }],
        }
    }

    #[test]
    fn summarises_the_most_urgent_first() {
        let mut pr = sample();
        assert_eq!(pr.summary(), Summary::ChecksFailed);
        pr.checks[0].state = CheckState::Pending;
        assert_eq!(pr.summary(), Summary::Comments);
        pr.threads[0].resolved = true;
        assert_eq!(pr.summary(), Summary::Running);
        pr.checks[0].state = CheckState::Passed;
        assert_eq!(pr.summary(), Summary::Ready);
        pr.decision = Some("changes_requested".into());
        assert_eq!(pr.summary(), Summary::ChangesRequested);
        pr.state = PrState::Merged;
        assert_eq!(pr.summary(), Summary::Merged);
    }

    #[test]
    fn the_brief_names_logs_places_and_the_branch() {
        let pr = sample();
        let threads: Vec<Thread> = pr.open_threads().cloned().collect();
        let text = brief(
            &pr,
            &[("test".into(), "error[E0308]: mismatched types".into())],
            &threads,
        );
        assert!(text.contains("### test"));
        assert!(text.contains("error[E0308]"));
        assert!(text.contains("`src/a.rs:3`, ana: Handle None here"));
        assert!(text.contains("  - bot: agreed"));
        assert!(text.contains("push to `fix/login`"));
        assert!(text.contains("do not merge"));
        assert!(!text.contains("### lint"));
    }

    #[test]
    fn tails_logs_without_colour() {
        let log = "a\n\u{1b}[31mb\u{1b}[0m\nc\n";
        assert_eq!(tail(log, 2), "b\nc");
    }
}
