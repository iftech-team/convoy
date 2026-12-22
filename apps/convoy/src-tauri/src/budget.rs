//! The budgets at work (convoy_core::budget): once a minute, while a
//! project has a limit, what its tasks and its day spent is compared with
//! it. Near a limit the window says so; at a task's limit its agents stop
//! and it needs attention; at the day's limit the project's queue pauses.

use crate::commands::Workspace;
use convoy_core::budget::{self, Level, Scope, Told};
use serde_json::json;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

const EVERY: Duration = Duration::from_secs(60);

pub fn start(app: AppHandle) {
    std::thread::Builder::new()
        .name("convoy-budgets".into())
        .spawn(move || {
            let told = Mutex::new(Told::default());
            std::thread::sleep(Duration::from_secs(20));
            loop {
                check(&app, &told);
                std::thread::sleep(EVERY);
            }
        })
        .ok();
}

fn check(app: &AppHandle, told: &Mutex<Told>) {
    let Some(workspace) = app.try_state::<Workspace>() else {
        return;
    };
    // Usage is only read while some project has a limit.
    let limited = workspace
        .with(|core| {
            Ok(core.state().projects.iter().any(|project| {
                let project = convoy_core::project_file::effective(project);
                project.budget_task.is_some() || project.budget_day.is_some()
            }))
        })
        .unwrap_or(false);
    if !limited {
        return;
    }
    let Some(spending) = crate::commands::usage::spending(app) else {
        return;
    };
    let alarms = workspace
        .with(|core| {
            Ok(budget::check(
                core.state(),
                &spending.by_session,
                &spending.today,
                &spending.by_project_today,
                &convoy_core::project_file::effective,
            ))
        })
        .unwrap_or_default();
    let fresh = told.lock().unwrap_or_else(|e| e.into_inner()).fresh(alarms);
    for alarm in fresh {
        let reason = alarm.reason();
        let over = alarm.level == Level::Over;
        match (&alarm.scope, over) {
            (Scope::Task(task), true) => stop_task(app, &workspace, task, &reason),
            (Scope::Day(project, _), true) => {
                let _ = crate::remote::remote_queue_stop(project.clone(), app.clone());
            }
            _ => {}
        }
        let task = match &alarm.scope {
            Scope::Task(task) => Some(task.clone()),
            Scope::Day(..) => None,
        };
        let _ = app.emit(
            "budget:alarm",
            json!({
                "over": over,
                "reason": reason,
                "taskId": task,
                "projectId": alarm.project_id,
            }),
        );
    }
}

/// The task's agents stop, and it needs attention with the reason.
fn stop_task(app: &AppHandle, workspace: &Workspace, task: &str, reason: &str) {
    let sessions = workspace
        .with(|core| {
            let task = core
                .state()
                .tasks
                .iter()
                .find(|item| item.id == task)
                .cloned();
            Ok(task
                .map(|task| budget::task_sessions(core.state(), &task))
                .unwrap_or_default())
        })
        .unwrap_or_default();
    if let (Some(terminals), Some(chats)) = (
        app.try_state::<Arc<crate::pty::Terminals>>(),
        app.try_state::<Arc<crate::chat::Chats>>(),
    ) {
        for id in &sessions {
            terminals.stop(id);
            chats.stop(id);
        }
    }
    let _ = workspace.act(|core| convoy_core::pipeline::attention(core, task, reason));
    let _ = app.emit("session:changed", "");
}
