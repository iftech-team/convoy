//! Spending limits, in dollars as `usage` estimates them: a task, with its
//! review and QA, and a project's day. At 80% a person is told; at 100% the
//! task's agents stop and it needs attention with the reason, or the
//! project's queue pauses until the next day.

use crate::model::{Project, State, Task, TaskStatus};
use std::collections::HashMap;

/// The share of a limit at which a person is warned.
pub const WARN: f64 = 0.8;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Level {
    Fine,
    Near,
    Over,
}

pub fn level(spent: f64, limit: Option<f64>) -> Level {
    match limit.filter(|limit| *limit > 0.0) {
        Some(limit) if spent >= limit => Level::Over,
        Some(limit) if spent >= limit * WARN => Level::Near,
        _ => Level::Fine,
    }
}

/// Every session that worked on a task: its builder, reviews of it, its QA.
pub fn task_sessions(state: &State, task: &Task) -> Vec<String> {
    let builders: Vec<&str> = state
        .sessions
        .iter()
        .filter(|session| session.task_id.as_deref() == Some(task.id.as_str()))
        .map(|session| session.id.as_str())
        .chain(task.session_id.as_deref())
        .collect();
    let mut ids: Vec<String> = state
        .sessions
        .iter()
        .filter(|session| {
            builders.contains(&session.id.as_str())
                || session.qa_of.as_deref() == Some(task.id.as_str())
                || session
                    .review_of
                    .as_deref()
                    .is_some_and(|of| builders.contains(&of))
        })
        .map(|session| session.id.clone())
        .collect();
    ids.sort();
    ids.dedup();
    ids
}

/// What a task has spent, from what each session spent.
pub fn task_spent(state: &State, task: &Task, by_session: &HashMap<String, f64>) -> f64 {
    task_sessions(state, task)
        .iter()
        .filter_map(|id| by_session.get(id))
        .sum()
}

/// What a limit applies to.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum Scope {
    Task(String),
    /// A project's day, `YYYY-MM-DD`.
    Day(String, String),
}

#[derive(Debug, Clone, PartialEq)]
pub struct Alarm {
    pub scope: Scope,
    pub level: Level,
    pub spent: f64,
    pub limit: f64,
    pub project_id: String,
}

impl Alarm {
    /// What a person is told, and what a stopped task says.
    pub fn reason(&self) -> String {
        let what = match &self.scope {
            Scope::Task(_) => "This task",
            Scope::Day(..) => "The project today",
        };
        match self.level {
            Level::Over => format!(
                "{what} reached its budget: ${:.2} of ${:.2}.",
                self.spent, self.limit
            ),
            _ => format!(
                "{what} has spent ${:.2} of its ${:.2} budget.",
                self.spent, self.limit
            ),
        }
    }
}

/// Tasks still being worked on.
fn active(task: &Task) -> bool {
    matches!(
        task.status,
        TaskStatus::Building | TaskStatus::Review | TaskStatus::Testing | TaskStatus::Changes
    )
}

/// The limits reached or near, from what each session spent and what each
/// project spent today. `effective` gives a project's limits, convoy.json
/// included.
pub fn check(
    state: &State,
    by_session: &HashMap<String, f64>,
    today: &str,
    by_project_today: &HashMap<String, f64>,
    effective: &dyn Fn(&Project) -> Project,
) -> Vec<Alarm> {
    let mut alarms = Vec::new();
    for project in &state.projects {
        let project = effective(project);
        if let Some(limit) = project.budget_task {
            for task in state
                .tasks
                .iter()
                .filter(|task| task.project_id == project.id && active(task))
            {
                let spent = task_spent(state, task, by_session);
                let level = level(spent, Some(limit));
                if level != Level::Fine {
                    alarms.push(Alarm {
                        scope: Scope::Task(task.id.clone()),
                        level,
                        spent,
                        limit,
                        project_id: project.id.clone(),
                    });
                }
            }
        }
        if let Some(limit) = project.budget_day {
            let spent = by_project_today.get(&project.id).copied().unwrap_or(0.0);
            let level = level(spent, Some(limit));
            if level != Level::Fine {
                alarms.push(Alarm {
                    scope: Scope::Day(project.id.clone(), today.to_string()),
                    level,
                    spent,
                    limit,
                    project_id: project.id.clone(),
                });
            }
        }
    }
    alarms
}

/// Alarms a person has not heard yet: each scope is told once per level.
#[derive(Debug, Default)]
pub struct Told {
    seen: HashMap<Scope, Level>,
}

impl Told {
    pub fn fresh(&mut self, alarms: Vec<Alarm>) -> Vec<Alarm> {
        alarms
            .into_iter()
            .filter(|alarm| {
                let before = self.seen.get(&alarm.scope).copied().unwrap_or(Level::Fine);
                if alarm.level > before {
                    self.seen.insert(alarm.scope.clone(), alarm.level);
                    true
                } else {
                    false
                }
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn state() -> State {
        let mut state: State = serde_json::from_value(json!({
            "schemaVersion": 4,
            "projects": [{"id": "p", "title": "P", "path": "/tmp/p", "budgetTask": 10.0, "budgetDay": 50.0}],
            "sessions": [
                {"id": "b", "projectID": "p", "agent": "claude", "title": "B", "prompt": "", "providerID": "x", "started": true, "taskID": "t"},
                {"id": "r", "projectID": "p", "agent": "codex", "title": "R", "prompt": "", "providerID": "y", "started": true, "reviewOf": "b"},
                {"id": "q", "projectID": "p", "agent": "codex", "title": "Q", "prompt": "", "providerID": "z", "started": true, "qaOf": "t"},
                {"id": "o", "projectID": "p", "agent": "codex", "title": "O", "prompt": "", "providerID": "w", "started": true}
            ],
            "tasks": [{"id": "t", "projectID": "p", "title": "T", "details": "", "findings": "", "agent": "claude", "status": "building", "mode": "none", "sessionID": "b"}]
        }))
        .unwrap();
        state.settings = Default::default();
        state
    }

    #[test]
    fn a_task_counts_its_review_and_qa() {
        let state = state();
        let task = &state.tasks[0];
        assert_eq!(task_sessions(&state, task), vec!["b", "q", "r"]);
        let spent = HashMap::from([
            ("b".to_string(), 5.0),
            ("r".to_string(), 2.0),
            ("q".to_string(), 1.5),
            ("o".to_string(), 100.0),
        ]);
        assert_eq!(task_spent(&state, task, &spent), 8.5);
        let alarms = check(&state, &spent, "2026-12-22", &HashMap::new(), &|p| {
            p.clone()
        });
        assert_eq!(alarms.len(), 1);
        assert_eq!(alarms[0].level, Level::Near);
        assert!(alarms[0].reason().contains("$8.50 of its $10.00"));
    }

    #[test]
    fn over_the_limit_stops_and_is_told_once() {
        let state = state();
        let spent = HashMap::from([("b".to_string(), 12.0)]);
        let today = HashMap::from([("p".to_string(), 60.0)]);
        let alarms = check(&state, &spent, "2026-12-22", &today, &|p| p.clone());
        assert!(alarms.iter().all(|alarm| alarm.level == Level::Over));
        assert_eq!(alarms.len(), 2);
        let mut told = Told::default();
        assert_eq!(told.fresh(alarms.clone()).len(), 2);
        assert!(told.fresh(alarms).is_empty());
        assert_eq!(level(1.0, None), Level::Fine);
        assert_eq!(level(1.0, Some(0.0)), Level::Fine);
    }
}
