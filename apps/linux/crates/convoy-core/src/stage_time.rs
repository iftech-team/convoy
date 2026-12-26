//! How long each stage of a task has worked: the time its page shows by the
//! stage's mark. Stamped in one place, on every workspace update, from what
//! the task says is at work, so no path that starts or ends a stage has to
//! remember to. Rounds of fixes and retries add up.

use crate::model::{State, Task, TaskStatus};
use crate::pipeline::ReviewStatus;
use crate::plan::PlanStatus;
use crate::publish::PublishStatus;
use crate::qa::QaStatus;
use crate::task_docs::DocsStatus;
use crate::time::{now_iso8601, parse_iso8601};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct StageTime {
    /// Since when it works, while it does.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since: Option<String>,
    /// Seconds of its earlier runs.
    #[serde(default)]
    pub spent: u64,
}

/// Each stage, by the key the window knows it by, and whether it works now.
/// Waiting — for a person, a review or a free test environment — is not work.
fn stages(task: &Task) -> [(&'static str, bool); 6] {
    [
        (
            "plan",
            task.plan
                .as_ref()
                .is_some_and(|run| run.status == PlanStatus::Drafting)
                && task.status == TaskStatus::Planning,
        ),
        ("build", task.status == TaskStatus::Building),
        (
            "review",
            task.review
                .as_ref()
                .is_some_and(|run| run.status == ReviewStatus::Reviewing),
        ),
        (
            "test",
            task.qa
                .as_ref()
                .is_some_and(|run| matches!(run.status, QaStatus::Checking | QaStatus::Testing)),
        ),
        (
            "publish",
            task.publish_run.as_ref().is_some_and(|run| {
                matches!(
                    run.status,
                    PublishStatus::Writing | PublishStatus::Publishing
                )
            }),
        ),
        (
            "document",
            task.docs_run
                .as_ref()
                .is_some_and(|run| run.status == DocsStatus::Writing),
        ),
    ]
}

/// Starts the clock of every stage that began to work and stops the clock of
/// every one that ended.
pub fn stamp(state: &mut State) {
    let now = now_iso8601();
    for task in &mut state.tasks {
        for (stage, works) in stages(task) {
            if works {
                let time = task.times.entry(stage.to_string()).or_default();
                time.since.get_or_insert_with(|| now.clone());
            } else if let Some(time) = task.times.get_mut(stage) {
                if let Some(since) = time.since.take() {
                    let seconds = parse_iso8601(&now)
                        .zip(parse_iso8601(&since))
                        .map_or(0, |(now, since)| now - since);
                    time.spent += u64::try_from(seconds).unwrap_or(0);
                }
            }
        }
    }
}

/// Convoy was closed, and nobody knows for how long the agents still worked:
/// a clock left running would count the night.
// ponytail: the run cut short is not counted at all; stamp a heartbeat if
// that time turns out to matter.
pub fn forget_running(task: &mut Task) {
    for time in task.times.values_mut() {
        time.since = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn state(status: &str, extra: serde_json::Value) -> State {
        let mut task = json!({
            "id": "t", "projectID": "p", "title": "T", "details": "", "findings": "",
            "agent": "claude", "status": status,
        });
        task.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        let mut state = State::default();
        state.tasks.push(serde_json::from_value(task).unwrap());
        state
    }

    #[test]
    fn rounds_of_work_add_up_and_waiting_does_not_count() {
        let earlier =
            json!({ "times": { "build": { "since": "2026-01-01T00:00:00.000Z", "spent": 60 } } });
        let mut state = state("building", earlier);
        stamp(&mut state);
        // Still at work: the clock it started with runs on.
        let build = state.tasks[0].times["build"].clone();
        assert_eq!(build.since.as_deref(), Some("2026-01-01T00:00:00.000Z"));
        assert_eq!(build.spent, 60);

        state.tasks[0].status = TaskStatus::Review;
        stamp(&mut state);
        let build = state.tasks[0].times["build"].clone();
        assert!(build.since.is_none());
        assert!(build.spent > 60);
        // Nothing works, so nothing changes.
        stamp(&mut state);
        assert_eq!(state.tasks[0].times["build"], build);

        // Sent back and built again: on top of the first round.
        state.tasks[0].status = TaskStatus::Building;
        stamp(&mut state);
        let again = &state.tasks[0].times["build"];
        assert!(again.since.is_some());
        assert_eq!(again.spent, build.spent);
    }

    #[test]
    fn a_task_that_never_ran_has_no_times_and_a_closed_app_does_not_count() {
        let mut idle = state("queued", json!({}));
        stamp(&mut idle);
        assert!(idle.tasks[0].times.is_empty());

        let mut left = state(
            "review",
            json!({ "times": { "review": { "since": "2026-01-01T00:00:00.000Z", "spent": 5 } } }),
        );
        forget_running(&mut left.tasks[0]);
        stamp(&mut left);
        assert_eq!(left.tasks[0].times["review"].spent, 5);
    }
}
