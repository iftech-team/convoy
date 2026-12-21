//! Watching a request: what Convoy last saw of it, and whether what it sees
//! now is news the agent has to act on.
//!
//! The agent is woken by a check that newly failed on the current head, a
//! review thread it has not been told of, a new conflict, or a reviewer newly
//! asking for changes. Watching stops by itself when the request is merged
//! or closed, after ten wakes in a row that were only comments (a
//! conversation, not work), and after eight reads in a row that failed.

use super::{PrState, PullRequest, Thread};
use serde::{Deserialize, Serialize};

/// How often a watched request is read, in seconds.
pub const EVERY: i64 = 120;
pub const COMMENT_WAKES: u32 = 10;
pub const READ_FAILURES: u32 = 8;

/// What a watch is for: a task's request, or a session's.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Owner {
    Task,
    Session,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Seen {
    pub head: String,
    /// Checks already reported failing on `head`.
    pub failed: Vec<String>,
    /// Threads already sent to the agent.
    pub threads: Vec<String>,
    pub decision: Option<String>,
    pub conflicts: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Watch {
    /// The task's or the session's id.
    pub id: String,
    pub owner: Owner,
    pub url: String,
    /// Whether the agent is woken by itself. Off still reads the request
    /// when it is shown.
    #[serde(default)]
    pub on: bool,
    #[serde(default)]
    pub checked: i64,
    #[serde(default)]
    pub seen: Seen,
    #[serde(default)]
    pub comment_wakes: u32,
    #[serde(default)]
    pub failures: u32,
    /// Why watching stopped by itself, shown to the person.
    #[serde(default)]
    pub stopped: Option<String>,
    /// The request as last read, for the window to show without asking.
    #[serde(default)]
    pub last: Option<PullRequest>,
    #[serde(default)]
    pub error: Option<String>,
}

impl Watch {
    pub fn new(id: &str, owner: Owner, url: &str, on: bool) -> Watch {
        Watch {
            id: id.to_string(),
            owner,
            url: url.to_string(),
            on,
            checked: 0,
            seen: Seen::default(),
            comment_wakes: 0,
            failures: 0,
            stopped: None,
            last: None,
            error: None,
        }
    }

    pub fn due(&self, now: i64) -> bool {
        self.on && self.stopped.is_none() && now - self.checked >= EVERY
    }
}

/// What a fresh read means.
#[derive(Debug, Clone, PartialEq)]
pub enum Verdict {
    Quiet,
    /// The agent has work: these failed checks and these threads are news.
    Wake {
        checks: Vec<String>,
        threads: Vec<Thread>,
        /// Only comments: no check failed, no conflict.
        comments_only: bool,
    },
    Stop(String),
}

/// Compares a read with what was seen, without changing anything.
pub fn decide(watch: &Watch, pr: &PullRequest) -> Verdict {
    match pr.state {
        PrState::Merged => return Verdict::Stop("merged".into()),
        PrState::Closed => return Verdict::Stop("closed".into()),
        PrState::Open => {}
    }
    let same_head = watch.seen.head == pr.head;
    let checks: Vec<String> = pr
        .failed()
        .map(|check| check.name.clone())
        .filter(|name| !same_head || !watch.seen.failed.contains(name))
        .collect();
    let threads: Vec<Thread> = pr
        .open_threads()
        .filter(|thread| !watch.seen.threads.contains(&thread.id))
        .cloned()
        .collect();
    let conflicts = pr.conflicts && !watch.seen.conflicts;
    let asked = pr.decision.as_deref() == Some("changes_requested")
        && watch.seen.decision.as_deref() != Some("changes_requested");
    if checks.is_empty() && threads.is_empty() && !conflicts && !asked {
        return Verdict::Quiet;
    }
    let comments_only = checks.is_empty() && !conflicts;
    if comments_only && watch.comment_wakes + 1 >= COMMENT_WAKES {
        return Verdict::Stop(format!("{COMMENT_WAKES} wakes in a row were only comments"));
    }
    Verdict::Wake {
        checks,
        threads,
        comments_only,
    }
}

/// Records a read: what it showed becomes seen, and the counters move.
pub fn record(watch: &mut Watch, pr: &PullRequest, verdict: &Verdict, now: i64) {
    watch.checked = now;
    watch.failures = 0;
    watch.error = None;
    if watch.seen.head != pr.head {
        watch.seen.failed.clear();
    }
    watch.seen.head = pr.head.clone();
    for check in pr.failed() {
        if !watch.seen.failed.contains(&check.name) {
            watch.seen.failed.push(check.name.clone());
        }
    }
    for thread in pr.open_threads() {
        if !watch.seen.threads.contains(&thread.id) {
            watch.seen.threads.push(thread.id.clone());
        }
    }
    watch.seen.decision = pr.decision.clone();
    watch.seen.conflicts = pr.conflicts;
    match verdict {
        Verdict::Wake { comments_only, .. } => {
            watch.comment_wakes = if *comments_only {
                watch.comment_wakes + 1
            } else {
                0
            };
        }
        Verdict::Stop(reason) => watch.stopped = Some(reason.clone()),
        Verdict::Quiet => {}
    }
    watch.last = Some(pr.clone());
}

/// Records a read that failed; enough of them in a row stop the watch.
pub fn record_failure(watch: &mut Watch, error: &str, now: i64) {
    watch.checked = now;
    watch.failures += 1;
    watch.error = Some(error.to_string());
    if watch.failures >= READ_FAILURES {
        watch.stopped = Some(format!("{READ_FAILURES} reads in a row failed: {error}"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pr::{parse_url, Check, CheckState};

    fn pr(head: &str, failed: &[&str], threads: &[&str]) -> PullRequest {
        PullRequest {
            reference: parse_url("https://github.com/o/r/pull/1").unwrap(),
            title: String::new(),
            state: PrState::Open,
            draft: false,
            decision: None,
            conflicts: false,
            head: head.into(),
            branch: "b".into(),
            base: "main".into(),
            checks: failed
                .iter()
                .map(|name| Check {
                    name: (*name).into(),
                    state: CheckState::Failed,
                    url: None,
                    job: None,
                })
                .collect(),
            threads: threads
                .iter()
                .map(|id| Thread {
                    id: (*id).into(),
                    path: None,
                    line: None,
                    author: "a".into(),
                    body: "b".into(),
                    replies: vec![],
                    url: None,
                    resolved: false,
                    outdated: false,
                })
                .collect(),
        }
    }

    #[test]
    fn wakes_once_per_failure_per_head() {
        let mut watch = Watch::new("t", Owner::Task, "u", true);
        let first = pr("h1", &["test"], &[]);
        let verdict = decide(&watch, &first);
        assert!(
            matches!(&verdict, Verdict::Wake { checks, comments_only: false, .. } if checks == &vec!["test".to_string()])
        );
        record(&mut watch, &first, &verdict, 100);
        assert_eq!(decide(&watch, &first), Verdict::Quiet);
        // A new push that fails the same check is news again.
        let again = pr("h2", &["test"], &[]);
        assert!(matches!(decide(&watch, &again), Verdict::Wake { .. }));
    }

    #[test]
    fn threads_are_told_once_and_comment_wakes_stop_at_the_limit() {
        let mut watch = Watch::new("t", Owner::Session, "u", true);
        for n in 0..(COMMENT_WAKES - 1) {
            let read = pr("h", &[], &[&format!("t{n}")]);
            let verdict = decide(&watch, &read);
            assert!(
                matches!(
                    verdict,
                    Verdict::Wake {
                        comments_only: true,
                        ..
                    }
                ),
                "wake {n}"
            );
            record(&mut watch, &read, &verdict, n as i64);
        }
        let read = pr("h", &[], &["last"]);
        let verdict = decide(&watch, &read);
        assert!(matches!(verdict, Verdict::Stop(_)));
        record(&mut watch, &read, &verdict, 99);
        assert!(watch.stopped.is_some());
        assert!(!watch.due(10_000));
    }

    #[test]
    fn a_failed_check_resets_the_comment_count() {
        let mut watch = Watch::new("t", Owner::Task, "u", true);
        watch.comment_wakes = 5;
        let read = pr("h", &["lint"], &["x"]);
        let verdict = decide(&watch, &read);
        record(&mut watch, &read, &verdict, 1);
        assert_eq!(watch.comment_wakes, 0);
    }

    #[test]
    fn merged_stops_and_reads_that_fail_stop_after_eight() {
        let watch = Watch::new("t", Owner::Task, "u", true);
        let mut merged = pr("h", &[], &[]);
        merged.state = PrState::Merged;
        assert_eq!(decide(&watch, &merged), Verdict::Stop("merged".into()));

        let mut watch = Watch::new("t", Owner::Task, "u", true);
        for n in 0..READ_FAILURES {
            assert!(watch.stopped.is_none());
            record_failure(&mut watch, "offline", n as i64);
        }
        assert!(watch.stopped.as_deref().unwrap().contains("offline"));
    }

    #[test]
    fn changes_requested_and_conflicts_wake_once() {
        let mut watch = Watch::new("t", Owner::Task, "u", true);
        let mut read = pr("h", &[], &[]);
        read.decision = Some("changes_requested".into());
        read.conflicts = true;
        let verdict = decide(&watch, &read);
        assert!(matches!(
            verdict,
            Verdict::Wake {
                comments_only: false,
                ..
            }
        ));
        record(&mut watch, &read, &verdict, 1);
        assert_eq!(decide(&watch, &read), Verdict::Quiet);
    }

    #[test]
    fn is_due_every_two_minutes_when_on() {
        let mut watch = Watch::new("t", Owner::Task, "u", false);
        assert!(!watch.due(1_000));
        watch.on = true;
        watch.checked = 1_000;
        assert!(!watch.due(1_000 + EVERY - 1));
        assert!(watch.due(1_000 + EVERY));
    }
}
