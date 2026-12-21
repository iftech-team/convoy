//! Pull requests after they are opened, as the window drives them: showing a
//! request's checks and review threads, a failed job's log, resolving a
//! thread, sending what is wrong to the agent, and the watch that does that
//! by itself. The rules are `convoy_core::pr` and `convoy_core::pipeline`;
//! this finds the folders, runs the CLIs off the window's thread, and keeps
//! `pull-requests.json`.

use convoy_core::model::TaskStatus;
use convoy_core::pipeline::{self, Action, Event};
use convoy_core::pr::store::Store;
use convoy_core::pr::watch::{self, Owner, Verdict, Watch};
use convoy_core::pr::{self, fetch, PullRequest, Summary};
use convoy_core::process::StdRunner;
use serde::Serialize;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Runtime, State};

use crate::chat::Chats;
use crate::commands::Workspace;
use crate::pty::Terminals;

/// One writer of `pull-requests.json` at a time.
#[derive(Default)]
pub struct Watches {
    lock: Mutex<()>,
}

/// How many due requests one tick reads, so a tick stays short.
const PER_TICK: usize = 4;

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_secs() as i64)
        .unwrap_or(0)
}

fn owner_of(owner: &str) -> Result<Owner, String> {
    match owner {
        "task" => Ok(Owner::Task),
        "session" => Ok(Owner::Session),
        _ => Err("Unknown owner.".into()),
    }
}

impl Watches {
    fn with<T>(
        &self,
        workspace: &Workspace,
        action: impl FnOnce(&mut Store) -> T,
    ) -> Result<T, String> {
        let _guard = self.lock.lock().map_err(|_| "Pull requests unavailable.")?;
        let folder = workspace.storage.root().to_path_buf();
        let mut store = Store::load(&folder);
        let result = action(&mut store);
        store.save(&folder).map_err(|e| e.to_string())?;
        Ok(result)
    }
}

/// The folder the CLIs run in, and the session the agent is: the task's
/// builder, or the session itself.
fn place(
    workspace: &Workspace,
    owner: Owner,
    id: &str,
) -> Result<(PathBuf, Option<String>, Option<String>), String> {
    workspace.act(|core| match owner {
        Owner::Task => {
            let task = core
                .state()
                .tasks
                .iter()
                .find(|task| task.id == id)
                .cloned()
                .ok_or_else(|| convoy_core::ConvoyError::message("Task not found."))?;
            let folder = match task
                .session_id
                .as_deref()
                .and_then(|session| core.session(session).ok().cloned())
            {
                Some(session) => convoy_core::worktree::directory_of(core, &session)?,
                None => core.project(&task.project_id)?.path.clone(),
            };
            Ok((folder, task.session_id.clone(), task.pr_url.clone()))
        }
        Owner::Session => {
            let session = core.session(id)?.clone();
            Ok((
                convoy_core::worktree::directory_of(core, &session)?,
                Some(id.to_string()),
                None,
            ))
        }
    })
}

#[derive(Serialize)]
pub struct PrView {
    pub url: Option<String>,
    pub on: bool,
    pub stopped: Option<String>,
    pub error: Option<String>,
    pub checked: i64,
    pub summary: Option<Summary>,
    pub pr: Option<PullRequest>,
}

fn view_of(watch: Option<&Watch>, url: Option<String>) -> PrView {
    PrView {
        url: url.or_else(|| watch.map(|watch| watch.url.clone())),
        on: watch.is_some_and(|watch| watch.on),
        stopped: watch.and_then(|watch| watch.stopped.clone()),
        error: watch.and_then(|watch| watch.error.clone()),
        checked: watch.map(|watch| watch.checked).unwrap_or(0),
        summary: watch
            .and_then(|watch| watch.last.as_ref())
            .map(PullRequest::summary),
        pr: watch.and_then(|watch| watch.last.clone()),
    }
}

async fn read_now(folder: PathBuf, url: String) -> Result<PullRequest, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let reference =
            pr::parse_url(&url).ok_or("Convoy does not know this kind of pull request link.")?;
        fetch::read(&StdRunner, &folder, &reference).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// A task's or a session's request, read again when `refresh` is set or
/// nothing was read yet. Reading for the window never wakes the agent: what
/// it shows is not marked seen, so the watch still acts on it.
#[tauri::command]
pub async fn pr_show(
    owner: String,
    id: String,
    refresh: bool,
    workspace: State<'_, Workspace>,
    watches: State<'_, Watches>,
) -> Result<PrView, String> {
    let owner = owner_of(&owner)?;
    let (folder, _, task_url) = place(&workspace, owner, &id)?;
    let url = match &task_url {
        Some(url) => Some(url.clone()),
        None => watches.with(&workspace, |store| {
            store.get(owner, &id).map(|watch| watch.url.clone())
        })?,
    };
    let Some(url) = url else {
        return Ok(view_of(None, None));
    };
    let current = watches.with(&workspace, |store| store.get(owner, &id).cloned())?;
    if !refresh
        && current
            .as_ref()
            .is_some_and(|watch| watch.last.is_some() && watch.url == url)
    {
        return Ok(view_of(current.as_ref(), Some(url)));
    }
    let read = read_now(folder, url.clone()).await;
    watches.with(&workspace, |store| {
        let entry = store.ensure(owner, &id, &url, owner == Owner::Task);
        match read {
            Ok(pr) => {
                entry.last = Some(pr);
                entry.error = None;
            }
            Err(error) => entry.error = Some(error),
        }
        view_of(Some(entry), Some(url.clone()))
    })
}

/// Finds the open request of a session's branch and starts showing it.
#[tauri::command]
pub async fn pr_find(
    id: String,
    workspace: State<'_, Workspace>,
    watches: State<'_, Watches>,
) -> Result<PrView, String> {
    let (folder, _, _) = place(&workspace, Owner::Session, &id)?;
    let found = {
        let folder = folder.clone();
        tauri::async_runtime::spawn_blocking(move || {
            fetch::find(&StdRunner, &folder).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| e.to_string())??
    };
    let Some(reference) = found else {
        return Err("This branch has no open pull request.".into());
    };
    let read = read_now(folder, reference.url.clone()).await;
    watches.with(&workspace, |store| {
        let entry = store.ensure(Owner::Session, &id, &reference.url, false);
        match read {
            Ok(pr) => entry.last = Some(pr),
            Err(error) => entry.error = Some(error),
        }
        view_of(Some(entry), Some(reference.url.clone()))
    })
}

/// Turns the watch on or off. On again starts afresh after a stop.
#[tauri::command]
pub fn pr_watch(
    owner: String,
    id: String,
    on: bool,
    workspace: State<'_, Workspace>,
    watches: State<'_, Watches>,
) -> Result<(), String> {
    let owner = owner_of(&owner)?;
    let (_, _, task_url) = place(&workspace, owner, &id)?;
    watches.with(&workspace, |store| {
        let url = task_url.or_else(|| store.get(owner, &id).map(|watch| watch.url.clone()));
        let Some(url) = url else {
            return Err("There is no pull request to watch.".to_string());
        };
        let entry = store.ensure(owner, &id, &url, on);
        entry.on = on;
        if on {
            entry.stopped = None;
            entry.failures = 0;
            entry.comment_wakes = 0;
            entry.checked = 0;
        }
        Ok(())
    })?
}

fn find_check(watch: Option<Watch>, name: &str) -> Result<(String, pr::Check), String> {
    let watch = watch.ok_or("Read the pull request first.")?;
    let check = watch
        .last
        .as_ref()
        .and_then(|pr| pr.checks.iter().find(|check| check.name == name).cloned())
        .ok_or("That check is gone. Refresh the pull request.")?;
    Ok((watch.url, check))
}

/// The end of a failed check's log.
#[tauri::command]
pub async fn pr_log(
    owner: String,
    id: String,
    check: String,
    workspace: State<'_, Workspace>,
    watches: State<'_, Watches>,
) -> Result<String, String> {
    let owner = owner_of(&owner)?;
    let (folder, _, _) = place(&workspace, owner, &id)?;
    let (url, check) = find_check(
        watches.with(&workspace, |store| store.get(owner, &id).cloned())?,
        &check,
    )?;
    tauri::async_runtime::spawn_blocking(move || {
        let reference = pr::parse_url(&url).ok_or("Unknown link.")?;
        fetch::log(&StdRunner, &folder, &reference, &check).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Resolves a review thread on the forge.
#[tauri::command]
pub async fn pr_resolve(
    owner: String,
    id: String,
    thread: String,
    workspace: State<'_, Workspace>,
    watches: State<'_, Watches>,
) -> Result<(), String> {
    let owner = owner_of(&owner)?;
    let (folder, _, _) = place(&workspace, owner, &id)?;
    let url = watches
        .with(&workspace, |store| {
            store.get(owner, &id).map(|watch| watch.url.clone())
        })?
        .ok_or("Read the pull request first.")?;
    let done = {
        let thread = thread.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let reference = pr::parse_url(&url).ok_or("Unknown link.")?;
            fetch::resolve(&StdRunner, &folder, &reference, &thread).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| e.to_string())?
    };
    done?;
    watches.with(&workspace, |store| {
        if let Some(pr) = store
            .get_mut(owner, &id)
            .and_then(|watch| watch.last.as_mut())
        {
            for item in pr.threads.iter_mut().filter(|item| item.id == thread) {
                item.resolved = true;
            }
        }
    })
}

/// The brief for these checks and threads, with the failed checks' logs.
fn brief_with_logs(
    folder: &std::path::Path,
    pr: &PullRequest,
    checks: &[String],
    threads: &[String],
) -> String {
    let mut shown = pr.clone();
    shown.checks.retain(|check| checks.contains(&check.name));
    let logs: Vec<(String, String)> = shown
        .failed()
        .filter_map(|check| {
            fetch::log(&StdRunner, folder, &pr.reference, check)
                .ok()
                .map(|log| (check.name.clone(), log))
        })
        .collect();
    let picked: Vec<pr::Thread> = pr
        .threads
        .iter()
        .filter(|thread| threads.contains(&thread.id))
        .cloned()
        .collect();
    pr::brief(&shown, &logs, &picked)
}

/// What sending `text` to `session` takes: typed into it when it runs,
/// otherwise kept for it and the session resumed.
fn deliver(
    workspace: &Workspace,
    terminals: &Terminals,
    chats: &Chats,
    task: &str,
    session: &str,
    text: String,
) -> Result<Vec<Action>, String> {
    if crate::chat::is_running(terminals, chats, session) {
        return Ok(vec![Action::Send {
            task: task.to_string(),
            session: session.to_string(),
            text,
        }]);
    }
    workspace.act(|core| convoy_core::qa::queue_feedback(core, session, &text))?;
    Ok(vec![Action::Start {
        task: task.to_string(),
        session: session.to_string(),
    }])
}

/// Sends these failing checks (with their logs) and these threads to the
/// agent, now. By hand it is not a fix round: the person chose to.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn pr_send(
    owner: String,
    id: String,
    checks: Vec<String>,
    threads: Vec<String>,
    workspace: State<'_, Workspace>,
    watches: State<'_, Watches>,
    terminals: State<'_, Arc<Terminals>>,
    chats: State<'_, Arc<Chats>>,
) -> Result<Vec<Action>, String> {
    let owner = owner_of(&owner)?;
    if checks.is_empty() && threads.is_empty() {
        return Err("Pick a failing check or a comment first.".into());
    }
    let (folder, session, _) = place(&workspace, owner, &id)?;
    let session = session.ok_or("This task has no session to send it to. Run the task first.")?;
    let pr = watches
        .with(&workspace, |store| {
            store.get(owner, &id).and_then(|watch| watch.last.clone())
        })?
        .ok_or("Read the pull request first.")?;
    let text = {
        let pr = pr.clone();
        let (checks, threads) = (checks.clone(), threads.clone());
        tauri::async_runtime::spawn_blocking(move || {
            brief_with_logs(&folder, &pr, &checks, &threads)
        })
        .await
        .map_err(|e| e.to_string())?
    };
    let task = if owner == Owner::Task {
        id.clone()
    } else {
        String::new()
    };
    let actions = deliver(&workspace, &terminals, &chats, &task, &session, text)?;
    // What was sent is not news to the watch any more.
    watches.with(&workspace, |store| {
        if let Some(entry) = store.get_mut(owner, &id) {
            for name in checks {
                if !entry.seen.failed.contains(&name) {
                    entry.seen.failed.push(name);
                }
            }
            entry.seen.head = pr.head.clone();
            for thread in threads {
                if !entry.seen.threads.contains(&thread) {
                    entry.seen.threads.push(thread);
                }
            }
        }
    })?;
    Ok(actions)
}

/// Whether a task's agent may be woken: it is not building, not stuck, and
/// not finished.
fn wakeable(status: TaskStatus) -> bool {
    matches!(
        status,
        TaskStatus::Pr | TaskStatus::Review | TaskStatus::Testing | TaskStatus::Changes
    )
}

/// Every half minute or so: watched requests that are due are read, and an
/// agent with work is woken — a task through the pipeline, so its fix
/// rounds count and it goes to Needs attention when they run out.
#[tauri::command]
pub async fn pr_tick<R: Runtime>(
    app: AppHandle<R>,
    workspace: State<'_, Workspace>,
    watches: State<'_, Watches>,
    terminals: State<'_, Arc<Terminals>>,
    chats: State<'_, Arc<Chats>>,
) -> Result<Vec<Action>, String> {
    let now = now();
    // Tasks with a request are watched unless someone turned it off; a
    // watch whose task or session is gone goes too.
    let (tasks, sessions): (Vec<(String, String, TaskStatus)>, Vec<String>) =
        workspace.with(|core| {
            let state = core.state();
            Ok((
                state
                    .tasks
                    .iter()
                    .filter_map(|task| Some((task.id.clone(), task.pr_url.clone()?, task.status)))
                    .collect(),
                state
                    .sessions
                    .iter()
                    .map(|session| session.id.clone())
                    .collect(),
            ))
        })?;
    let due: Vec<Watch> = watches.with(&workspace, |store| {
        for (id, url, status) in &tasks {
            if !matches!(status, TaskStatus::Done | TaskStatus::Failed) {
                store.ensure(Owner::Task, id, url, true);
            }
        }
        store.retain(|owner, id| match owner {
            Owner::Task => tasks.iter().any(|(task, _, status)| {
                task == id && !matches!(status, TaskStatus::Done | TaskStatus::Failed)
            }),
            Owner::Session => sessions.iter().any(|session| session == id),
        });
        store
            .watches
            .iter()
            .filter(|watch| watch.due(now))
            .filter(|watch| {
                watch.owner == Owner::Session
                    || tasks
                        .iter()
                        .any(|(id, _, status)| id == &watch.id && wakeable(*status))
            })
            .take(PER_TICK)
            .cloned()
            .collect()
    })?;
    if due.is_empty() {
        return Ok(Vec::new());
    }

    let mut actions = Vec::new();
    for current in due {
        let Ok((folder, session, _)) = place(&workspace, current.owner, &current.id) else {
            continue;
        };
        let read = read_now(folder.clone(), current.url.clone()).await;
        let pr = match read {
            Ok(pr) => pr,
            Err(error) => {
                watches.with(&workspace, |store| {
                    if let Some(entry) = store.get_mut(current.owner, &current.id) {
                        watch::record_failure(entry, &error, now);
                    }
                })?;
                continue;
            }
        };
        let verdict = watch::decide(&current, &pr);
        watches.with(&workspace, |store| {
            if let Some(entry) = store.get_mut(current.owner, &current.id) {
                watch::record(entry, &pr, &verdict, now);
            }
        })?;
        let task = if current.owner == Owner::Task {
            current.id.clone()
        } else {
            String::new()
        };
        match verdict {
            Verdict::Quiet => {}
            Verdict::Stop(reason) => actions.push(Action::Notice {
                task: task.clone(),
                event: if reason == "merged" {
                    "pr_merged"
                } else {
                    "pr_stopped"
                },
                detail: format!("{}\n{}", pr.title, reason),
            }),
            Verdict::Wake {
                checks, threads, ..
            } => {
                let ids: Vec<String> = threads.iter().map(|thread| thread.id.clone()).collect();
                let text = {
                    let (pr, folder) = (pr.clone(), folder.clone());
                    tauri::async_runtime::spawn_blocking(move || {
                        brief_with_logs(&folder, &pr, &checks, &ids)
                    })
                    .await
                    .map_err(|e| e.to_string())?
                };
                match current.owner {
                    Owner::Task => {
                        let id = current.id.clone();
                        actions.extend(crate::pipeline::run(
                            &workspace,
                            &terminals,
                            &chats,
                            |core, context| {
                                pipeline::handle(core, context, &id, Event::PullRequest(text))
                            },
                        )?);
                    }
                    Owner::Session => {
                        if let Some(session) = session {
                            actions.push(Action::Notice {
                                task: String::new(),
                                event: "pr_fixing",
                                detail: pr.title.clone(),
                            });
                            actions.extend(deliver(
                                &workspace, &terminals, &chats, "", &session, text,
                            )?);
                        }
                    }
                }
            }
        }
    }
    let _ = app.emit("pr:changed", ());
    Ok(actions)
}

/// Every task's request summary, for the task list, without reading.
#[tauri::command]
pub fn pr_summaries(
    workspace: State<'_, Workspace>,
    watches: State<'_, Watches>,
) -> Result<Vec<(String, Summary)>, String> {
    watches.with(&workspace, |store| {
        store
            .watches
            .iter()
            .filter(|watch| watch.owner == Owner::Task)
            .filter_map(|watch| Some((watch.id.clone(), watch.last.as_ref()?.summary())))
            .collect()
    })
}
