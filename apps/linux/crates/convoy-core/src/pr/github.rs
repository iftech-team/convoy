//! GitHub, as `gh` answers: `gh pr view --json` for the request and its
//! checks, a GraphQL query for its review threads (which `pr view` lacks).

use super::{Check, CheckState, PrRef, PrState, PullRequest, Thread};
use serde_json::Value;

/// The fields asked of `gh pr view --json`.
pub const VIEW_FIELDS: &str =
    "number,url,title,state,isDraft,reviewDecision,mergeable,headRefName,baseRefName,headRefOid,statusCheckRollup";

/// The review threads, first hundred, each with its first twenty comments.
pub const THREADS_QUERY: &str = "query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){reviewThreads(first:100){nodes{id isResolved isOutdated path line originalLine comments(first:20){nodes{author{login} body url}}}}}}}";

/// Marks a thread resolved.
pub const RESOLVE_MUTATION: &str =
    "mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}";

fn text(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

/// A GitHub Actions job id from a check's link,
/// `…/actions/runs/<run>/job/<job>`.
pub fn job_id(url: &str) -> Option<String> {
    let (_, tail) = url.split_once("/actions/runs/")?;
    let mut parts = tail.split('/');
    let _run = parts.next()?;
    if parts.next()? != "job" {
        return None;
    }
    let job = parts.next()?.split(['?', '#']).next()?;
    job.chars()
        .all(|c| c.is_ascii_digit())
        .then(|| job.to_string())
        .filter(|job| !job.is_empty())
}

fn check(item: &Value) -> Option<Check> {
    match item.get("__typename").and_then(Value::as_str) {
        Some("StatusContext") => {
            let state = match text(item, "state").as_str() {
                "SUCCESS" => CheckState::Passed,
                "FAILURE" | "ERROR" => CheckState::Failed,
                _ => CheckState::Pending,
            };
            let url = Some(text(item, "targetUrl")).filter(|url| !url.is_empty());
            Some(Check {
                name: text(item, "context"),
                state,
                url,
                job: None,
            })
        }
        _ => {
            let name = text(item, "name");
            if name.is_empty() {
                return None;
            }
            let state = if text(item, "status") != "COMPLETED" {
                CheckState::Pending
            } else {
                match text(item, "conclusion").as_str() {
                    "SUCCESS" | "NEUTRAL" => CheckState::Passed,
                    "SKIPPED" | "STALE" => CheckState::Skipped,
                    _ => CheckState::Failed,
                }
            };
            let url = Some(text(item, "detailsUrl")).filter(|url| !url.is_empty());
            let workflow = text(item, "workflowName");
            Some(Check {
                name: if workflow.is_empty() {
                    name
                } else {
                    format!("{workflow} / {name}")
                },
                state,
                job: url.as_deref().and_then(job_id),
                url,
            })
        }
    }
}

/// `gh pr view --json VIEW_FIELDS` and the threads query's answer, as one
/// request. A check that ran more than once counts by its newest run: the
/// rollup already lists only the latest per name.
pub fn parse(reference: &PrRef, view: &Value, threads: Option<&Value>) -> PullRequest {
    let state = match text(view, "state").as_str() {
        "MERGED" => PrState::Merged,
        "CLOSED" => PrState::Closed,
        _ => PrState::Open,
    };
    let decision = match text(view, "reviewDecision").as_str() {
        "APPROVED" => Some("approved".to_string()),
        "CHANGES_REQUESTED" => Some("changes_requested".to_string()),
        "REVIEW_REQUIRED" => Some("review_required".to_string()),
        _ => None,
    };
    let checks = view
        .get("statusCheckRollup")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(check).collect())
        .unwrap_or_default();
    let threads = threads
        .and_then(|value| value.pointer("/data/repository/pullRequest/reviewThreads/nodes"))
        .and_then(Value::as_array)
        .map(|nodes| nodes.iter().filter_map(thread).collect())
        .unwrap_or_default();
    let url = Some(text(view, "url")).filter(|url| !url.is_empty());
    PullRequest {
        reference: PrRef {
            url: url.unwrap_or_else(|| reference.url.clone()),
            ..reference.clone()
        },
        title: text(view, "title"),
        state,
        draft: view
            .get("isDraft")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        decision,
        conflicts: text(view, "mergeable") == "CONFLICTING",
        head: text(view, "headRefOid"),
        branch: text(view, "headRefName"),
        base: text(view, "baseRefName"),
        checks,
        threads,
    }
}

fn thread(node: &Value) -> Option<Thread> {
    let comments = node.pointer("/comments/nodes")?.as_array()?;
    let first = comments.first()?;
    let author = |comment: &Value| {
        comment
            .pointer("/author/login")
            .and_then(Value::as_str)
            .unwrap_or("someone")
            .to_string()
    };
    let line = node
        .get("line")
        .and_then(Value::as_u64)
        .or_else(|| node.get("originalLine").and_then(Value::as_u64));
    Some(Thread {
        id: text(node, "id"),
        path: Some(text(node, "path")).filter(|path| !path.is_empty()),
        line,
        author: author(first),
        body: text(first, "body"),
        replies: comments
            .iter()
            .skip(1)
            .map(|comment| format!("{}: {}", author(comment), text(comment, "body")))
            .collect(),
        url: Some(text(first, "url")).filter(|url| !url.is_empty()),
        resolved: node
            .get("isResolved")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        outdated: node
            .get("isOutdated")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pr::{parse_url, Summary};
    use serde_json::json;

    #[test]
    fn reads_a_view_with_checks_and_threads() {
        let reference = parse_url("https://github.com/o/r/pull/5").unwrap();
        let view = json!({
            "number": 5, "url": "https://github.com/o/r/pull/5", "title": "Fix login",
            "state": "OPEN", "isDraft": false, "reviewDecision": "CHANGES_REQUESTED",
            "mergeable": "MERGEABLE", "headRefName": "fix/login", "baseRefName": "main",
            "headRefOid": "abc123",
            "statusCheckRollup": [
                {"__typename": "CheckRun", "name": "test", "status": "COMPLETED", "conclusion": "FAILURE",
                 "detailsUrl": "https://github.com/o/r/actions/runs/111/job/222", "workflowName": "CI"},
                {"__typename": "CheckRun", "name": "lint", "status": "IN_PROGRESS", "conclusion": "",
                 "detailsUrl": "https://github.com/o/r/actions/runs/111/job/223", "workflowName": "CI"},
                {"__typename": "CheckRun", "name": "docs", "status": "COMPLETED", "conclusion": "SKIPPED", "detailsUrl": ""},
                {"__typename": "StatusContext", "context": "vercel", "state": "SUCCESS", "targetUrl": "https://vercel.com/x"}
            ]
        });
        let threads = json!({"data": {"repository": {"pullRequest": {"reviewThreads": {"nodes": [
            {"id": "PRRT_1", "isResolved": false, "isOutdated": false, "path": "src/a.rs", "line": 10,
             "comments": {"nodes": [{"author": {"login": "ana"}, "body": "Why unwrap?", "url": "https://github.com/o/r/pull/5#d1"},
                                    {"author": {"login": "bob"}, "body": "+1", "url": ""}]}},
            {"id": "PRRT_2", "isResolved": true, "isOutdated": false, "path": "src/b.rs", "line": null, "originalLine": 4,
             "comments": {"nodes": [{"author": null, "body": "ok", "url": ""}]}}
        ]}}}}});
        let pr = parse(&reference, &view, Some(&threads));
        assert_eq!(pr.branch, "fix/login");
        assert_eq!(pr.decision.as_deref(), Some("changes_requested"));
        assert_eq!(pr.checks.len(), 4);
        assert_eq!(pr.checks[0].name, "CI / test");
        assert_eq!(pr.checks[0].state, CheckState::Failed);
        assert_eq!(pr.checks[0].job.as_deref(), Some("222"));
        assert_eq!(pr.checks[1].state, CheckState::Pending);
        assert_eq!(pr.checks[2].state, CheckState::Skipped);
        assert_eq!(pr.checks[3].state, CheckState::Passed);
        assert_eq!(pr.threads.len(), 2);
        assert_eq!(pr.threads[0].replies, vec!["bob: +1".to_string()]);
        assert_eq!(pr.threads[1].line, Some(4));
        assert_eq!(pr.threads[1].author, "someone");
        assert_eq!(pr.open_threads().count(), 1);
        assert_eq!(pr.summary(), Summary::ChecksFailed);
    }

    #[test]
    fn reads_merged_and_conflicting() {
        let reference = parse_url("https://github.com/o/r/pull/5").unwrap();
        let pr = parse(&reference, &json!({"state": "MERGED"}), None);
        assert_eq!(pr.state, PrState::Merged);
        let pr = parse(
            &reference,
            &json!({"state": "OPEN", "mergeable": "CONFLICTING"}),
            None,
        );
        assert!(pr.conflicts);
        assert_eq!(pr.summary(), Summary::Conflicts);
    }

    #[test]
    fn finds_job_ids() {
        assert_eq!(
            job_id("https://github.com/o/r/actions/runs/1/job/2?pr=3").as_deref(),
            Some("2")
        );
        assert_eq!(job_id("https://github.com/o/r/actions/runs/1"), None);
        assert_eq!(job_id("https://ci.example/build/1"), None);
    }
}
