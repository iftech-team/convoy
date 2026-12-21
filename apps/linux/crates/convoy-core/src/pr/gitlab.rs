//! GitLab, as its REST API answers through `glab api`: the merge request,
//! its discussions, and the jobs of its head pipeline.

use super::{Check, CheckState, PrRef, PrState, PullRequest, Thread};
use serde_json::Value;

fn text(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

/// A project path as the API wants it in a URL: every `/` escaped.
pub fn encode(path: &str) -> String {
    let mut out = String::new();
    for byte in path.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn job(item: &Value) -> Option<Check> {
    let name = text(item, "name");
    if name.is_empty() {
        return None;
    }
    let allowed = item
        .get("allow_failure")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let state = match text(item, "status").as_str() {
        "success" => CheckState::Passed,
        "failed" if allowed => CheckState::Skipped,
        "failed" => CheckState::Failed,
        "skipped" | "canceled" | "manual" => CheckState::Skipped,
        _ => CheckState::Pending,
    };
    let stage = text(item, "stage");
    Some(Check {
        name: if stage.is_empty() {
            name
        } else {
            format!("{stage} / {name}")
        },
        state,
        url: Some(text(item, "web_url")).filter(|url| !url.is_empty()),
        job: item
            .get("id")
            .and_then(Value::as_u64)
            .map(|id| id.to_string()),
    })
}

fn discussion(item: &Value) -> Option<Thread> {
    let notes = item.get("notes")?.as_array()?;
    let first = notes.first()?;
    let resolvable = first
        .get("resolvable")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !resolvable
        || first
            .get("system")
            .and_then(Value::as_bool)
            .unwrap_or(false)
    {
        return None;
    }
    let author = |note: &Value| {
        note.pointer("/author/username")
            .and_then(Value::as_str)
            .unwrap_or("someone")
            .to_string()
    };
    let position = first.get("position");
    let path = position.and_then(|position| {
        Some(text(position, "new_path"))
            .filter(|path| !path.is_empty())
            .or_else(|| Some(text(position, "old_path")).filter(|path| !path.is_empty()))
    });
    let line = position.and_then(|position| {
        position
            .get("new_line")
            .and_then(Value::as_u64)
            .or_else(|| position.get("old_line").and_then(Value::as_u64))
    });
    Some(Thread {
        id: text(item, "id"),
        path,
        line,
        author: author(first),
        body: text(first, "body"),
        replies: notes
            .iter()
            .skip(1)
            .filter(|note| !note.get("system").and_then(Value::as_bool).unwrap_or(false))
            .map(|note| format!("{}: {}", author(note), text(note, "body")))
            .collect(),
        url: None,
        resolved: first
            .get("resolved")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        outdated: false,
    })
}

/// The merge request, its discussions and its head pipeline's jobs.
pub fn parse(
    reference: &PrRef,
    mr: &Value,
    discussions: Option<&Value>,
    jobs: Option<&Value>,
) -> PullRequest {
    let state = match text(mr, "state").as_str() {
        "merged" => PrState::Merged,
        "closed" | "locked" => PrState::Closed,
        _ => PrState::Open,
    };
    let status = text(mr, "detailed_merge_status");
    let decision = match status.as_str() {
        "requested_changes" => Some("changes_requested".to_string()),
        "not_approved" => Some("review_required".to_string()),
        _ if mr.get("approved").and_then(Value::as_bool) == Some(true) => {
            Some("approved".to_string())
        }
        _ => None,
    };
    let mut checks: Vec<Check> = jobs
        .and_then(Value::as_array)
        .map(|items| {
            // A retried job is listed once per try, newest first: keep that one.
            let mut seen = std::collections::HashSet::new();
            items
                .iter()
                .filter_map(job)
                .filter(|check| seen.insert(check.name.clone()))
                .collect()
        })
        .unwrap_or_default();
    if checks.is_empty() {
        if let Some(pipeline) = mr.get("head_pipeline").filter(|value| value.is_object()) {
            let state = match text(pipeline, "status").as_str() {
                "success" => CheckState::Passed,
                "failed" => CheckState::Failed,
                "skipped" | "canceled" | "manual" => CheckState::Skipped,
                _ => CheckState::Pending,
            };
            checks.push(Check {
                name: "pipeline".into(),
                state,
                url: Some(text(pipeline, "web_url")).filter(|url| !url.is_empty()),
                job: None,
            });
        }
    }
    let threads = discussions
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(discussion).collect())
        .unwrap_or_default();
    let draft = mr.get("draft").and_then(Value::as_bool).unwrap_or(false)
        || mr
            .get("work_in_progress")
            .and_then(Value::as_bool)
            .unwrap_or(false);
    PullRequest {
        reference: PrRef {
            url: Some(text(mr, "web_url"))
                .filter(|url| !url.is_empty())
                .unwrap_or_else(|| reference.url.clone()),
            ..reference.clone()
        },
        title: text(mr, "title"),
        state,
        draft,
        decision,
        conflicts: mr
            .get("has_conflicts")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            || status == "conflict",
        head: text(mr, "sha"),
        branch: text(mr, "source_branch"),
        base: text(mr, "target_branch"),
        checks,
        threads,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pr::{parse_url, Summary};
    use serde_json::json;

    #[test]
    fn reads_a_merge_request_with_jobs_and_discussions() {
        let reference =
            parse_url("https://gitlab.example.com/wallet/api/-/merge_requests/7").unwrap();
        let mr = json!({
            "iid": 7, "title": "Limits", "state": "opened", "draft": false, "has_conflicts": false,
            "detailed_merge_status": "requested_changes", "sha": "def", "source_branch": "feat/limits",
            "target_branch": "develop", "web_url": "https://gitlab.example.com/wallet/api/-/merge_requests/7",
            "head_pipeline": {"id": 99, "status": "failed", "web_url": "https://gitlab.example.com/p/99"}
        });
        let jobs = json!([
            {"id": 3, "name": "phpunit", "stage": "test", "status": "failed", "web_url": "https://j/3"},
            {"id": 2, "name": "phpunit", "stage": "test", "status": "success", "web_url": "https://j/2"},
            {"id": 4, "name": "phpstan", "stage": "lint", "status": "failed", "allow_failure": true},
            {"id": 5, "name": "deploy", "stage": "deploy", "status": "manual"}
        ]);
        let discussions = json!([
            {"id": "d1", "notes": [
                {"body": "Use a transaction", "author": {"username": "ana"}, "resolvable": true, "resolved": false,
                 "system": false, "position": {"new_path": "app/Limits.php", "new_line": 12}},
                {"body": "done?", "author": {"username": "bob"}, "system": false}
            ]},
            {"id": "d2", "notes": [{"body": "added 1 commit", "system": true, "resolvable": false}]},
            {"id": "d3", "notes": [{"body": "General", "author": {"username": "ana"}, "resolvable": true, "resolved": true, "system": false}]}
        ]);
        let pr = parse(&reference, &mr, Some(&discussions), Some(&jobs));
        assert_eq!(pr.branch, "feat/limits");
        assert_eq!(pr.base, "develop");
        assert_eq!(pr.decision.as_deref(), Some("changes_requested"));
        assert_eq!(pr.checks.len(), 3);
        assert_eq!(pr.checks[0].name, "test / phpunit");
        assert_eq!(pr.checks[0].state, CheckState::Failed);
        assert_eq!(pr.checks[0].job.as_deref(), Some("3"));
        assert_eq!(pr.checks[1].state, CheckState::Skipped);
        assert_eq!(pr.threads.len(), 2);
        assert_eq!(pr.threads[0].path.as_deref(), Some("app/Limits.php"));
        assert_eq!(pr.threads[0].line, Some(12));
        assert_eq!(pr.threads[0].replies, vec!["bob: done?".to_string()]);
        assert!(pr.threads[1].resolved);
        assert_eq!(pr.summary(), Summary::ChecksFailed);
    }

    #[test]
    fn falls_back_to_the_pipeline_and_reads_states() {
        let reference = parse_url("https://gitlab.example.com/g/p/-/merge_requests/1").unwrap();
        let pr = parse(
            &reference,
            &json!({"state": "opened", "head_pipeline": {"status": "running"}}),
            None,
            None,
        );
        assert_eq!(pr.checks[0].state, CheckState::Pending);
        assert_eq!(pr.summary(), Summary::Running);
        let pr = parse(&reference, &json!({"state": "merged"}), None, None);
        assert_eq!(pr.state, PrState::Merged);
        let pr = parse(
            &reference,
            &json!({"state": "opened", "detailed_merge_status": "conflict"}),
            None,
            None,
        );
        assert!(pr.conflicts);
    }

    #[test]
    fn encodes_project_paths() {
        assert_eq!(encode("wallet/api-server"), "wallet%2Fapi-server");
    }
}
