//! Worktrees that are no longer needed (convoy_core::cleanup), at work: once
//! an hour the ones due go and the window says so; Settings lists them all
//! and removes what the person picked; and resuming a session whose worktree
//! went for idleness brings it back first.

use crate::chat::Chats;
use crate::commands::{Repositories, Workspace};
use crate::preview::Previews;
use crate::pty::Terminals;
use convoy_core::cleanup::{self, Tree};
use convoy_core::Git;
use serde::Serialize;
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, Runtime};

const EVERY: Duration = Duration::from_secs(60 * 60);

pub fn start(app: AppHandle) {
    std::thread::Builder::new()
        .name("convoy-cleanup".into())
        .spawn(move || {
            // The window and its agents come first.
            std::thread::sleep(Duration::from_secs(30));
            loop {
                archive(&app);
                sweep(&app);
                std::thread::sleep(EVERY);
            }
        })
        .ok();
}

/// Moves the sessions nobody uses to the archive and tells the window.
fn archive<R: Runtime>(app: &AppHandle<R>) {
    let workspace = app.state::<Workspace>();
    let terminals = app.state::<Arc<Terminals>>();
    let chats = app.state::<Arc<Chats>>();
    let archived = workspace.act(|core| {
        let busy = |id: &str| crate::chat::is_running(&terminals, &chats, id);
        let old = cleanup::set_aside(core.state(), &workspace.storage, &busy, now());
        if !old.is_empty() {
            core.update(|state| {
                for session in &mut state.sessions {
                    if old.contains(&session.id) {
                        session.archived = Some(true);
                    }
                }
                Ok(())
            })?;
        }
        Ok(old.len())
    });
    if let Ok(count @ 1..) = archived {
        let _ = app.emit("sessions:archived", count);
    }
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_secs() as i64)
}

/// Removes what is due and tells the window. A worktree that could not be
/// removed is left for the next time, and for the list in Settings, which
/// says why.
fn sweep<R: Runtime>(app: &AppHandle<R>) {
    let due: Vec<PathBuf> = scan(app, None, false)
        .into_iter()
        .filter(|tree| tree.due)
        .map(|tree| tree.directory)
        .collect();
    let report = clean(app, &due, |tree| tree.due.then_some(false));
    if report.removed > 0 {
        let _ = app.emit(
            "worktrees:cleaned",
            json!({ "removed": report.removed, "bytes": report.bytes }),
        );
    }
}

fn scan<R: Runtime>(app: &AppHandle<R>, only: Option<&[PathBuf]>, measure: bool) -> Vec<Tree> {
    let workspace = app.state::<Workspace>();
    let Ok(state) = workspace.with(|core| Ok(core.state().clone())) else {
        return Vec::new();
    };
    let terminals = app.state::<Arc<Terminals>>();
    let chats = app.state::<Arc<Chats>>();
    let previews = app.state::<Previews>();
    let busy = |folder: &Path, sessions: &[String]| {
        previews.serves(folder)
            || sessions
                .iter()
                .any(|id| crate::chat::is_running(&terminals, &chats, id))
    };
    cleanup::scan(
        &state,
        &workspace.storage,
        &Git::default(),
        only,
        measure,
        &busy,
        now(),
    )
}

#[derive(Serialize, Default)]
pub struct Report {
    pub removed: usize,
    pub bytes: u64,
    /// The worktrees that stayed: title and reason.
    pub failed: Vec<(String, String)>,
}

/// Removes these worktrees. Each is read again first, with its sessions held
/// so none starts in it meanwhile; `allow` then says whether it still goes,
/// and whether what is unsaved in it goes too.
fn clean<R: Runtime>(
    app: &AppHandle<R>,
    directories: &[PathBuf],
    allow: impl Fn(&Tree) -> Option<bool>,
) -> Report {
    let workspace = app.state::<Workspace>();
    let repositories = app.state::<Repositories>();
    let terminals = app.state::<Arc<Terminals>>();
    let mut report = Report::default();
    for directory in directories {
        let users = workspace
            .with(|core| Ok(cleanup::users(core.state(), directory)))
            .unwrap_or_default();
        let held: Result<Vec<_>, String> = users.iter().map(|id| terminals.reserve(id)).collect();
        // Held under its own folder: nothing stages or commits in it while it
        // goes, and the rest of the repository need not wait.
        repositories.with(directory, || {
            let Some(tree) = scan(app, Some(std::slice::from_ref(directory)), true).pop() else {
                return;
            };
            let Some(force) = allow(&tree) else {
                return;
            };
            let done = held.map(|_held| {
                cleanup::remove(&Git::default(), &workspace.storage, &tree, force)
                    .map_err(|error| error.to_string())
                    .and_then(|_| workspace.act(|core| cleanup::record(core, &tree)))
            });
            match done.and_then(|done| done) {
                Ok(()) => {
                    report.removed += 1;
                    report.bytes += tree.bytes;
                }
                Err(error) => report.failed.push((tree.title, error)),
            }
        });
    }
    report
}

/// Every worktree Convoy made, what it takes and why it stays or goes.
#[tauri::command]
pub async fn worktrees_scan(app: AppHandle) -> Result<Vec<Tree>, String> {
    tauri::async_runtime::spawn_blocking(move || scan(&app, None, true))
        .await
        .map_err(|error| error.to_string())
}

/// Removes the worktrees a person picked. Those in `discard` go with their
/// uncommitted files: they were asked about by name.
#[tauri::command]
pub async fn worktrees_clean(
    app: AppHandle,
    directories: Vec<PathBuf>,
    discard: Vec<PathBuf>,
) -> Result<Report, String> {
    tauri::async_runtime::spawn_blocking(move || {
        clean(&app, &directories, |tree| {
            Some(discard.contains(&tree.directory))
        })
    })
    .await
    .map_err(|error| error.to_string())
}

/// Brings back the worktree a session is about to be resumed in, set up as
/// when it was made. Does nothing for a session that has its folder. Returns
/// what went wrong with the setup, which does not stop the session.
pub fn restore<R: Runtime>(app: &AppHandle<R>, id: &str) -> Result<Option<String>, String> {
    let workspace = app.state::<Workspace>();
    let directory = workspace.act(|core| {
        let session = core.session(id)?;
        Ok(session
            .working_directory
            .clone()
            .filter(|_| session.worktree_removed() && !session.is_archived()))
    })?;
    let Some(directory) = directory else {
        return Ok(None);
    };
    let terminals = app.state::<Arc<Terminals>>();
    let _held = terminals.reserve(id)?;
    let root = workspace.storage.worktrees();
    let plan = app.state::<Repositories>().with(&directory, || {
        // A review of the same folder may just have brought it back.
        if !workspace.act(|core| Ok(core.session(id)?.worktree_removed()))? {
            return Ok(None);
        }
        let plan = workspace.act(|core| convoy_core::worktree::plan_restore(core, id, &root))?;
        convoy_core::worktree::restore_checkout(&Git::default(), &plan)
            .map_err(|error| error.to_string())?;
        workspace.act(|core| convoy_core::worktree::record_restore(core, &plan.directory))?;
        Ok::<_, String>(Some(plan))
    })?;
    Ok(plan.and_then(|plan| {
        convoy_core::worktree::setup_within(
            &plan.project_path,
            &plan.directory,
            &plan.shared_paths,
            plan.setup_command
                .as_deref()
                .filter(|value| !value.trim().is_empty()),
            &convoy_core::StdRunner,
            Duration::from_secs(15 * 60),
        )
        .err()
        .map(|error| error.to_string())
    }))
}

#[tauri::command]
pub async fn worktree_restore(app: AppHandle, id: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || restore(&app, &id))
        .await
        .map_err(|error| error.to_string())?
}

/// Drops the turn checkpoints of sessions just removed from Convoy, in the
/// background. `turns` was read before they went.
pub fn forget_turns(turns: Vec<(PathBuf, Vec<String>)>) {
    if turns.is_empty() {
        return;
    }
    std::thread::spawn(move || {
        for (repository, sessions) in turns {
            cleanup::forget_turns(&Git::default(), &repository, &sessions);
        }
    });
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use convoy_core::model::Agent;
    use convoy_core::workspace::NewSession;
    use convoy_core::{worktree, Storage};

    /// The whole round on a real repository: a session in use keeps its
    /// worktree, one set aside loses it, and resuming brings it back.
    #[test]
    fn a_worktree_goes_only_when_free_and_comes_back_on_resume() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path().join("repo");
        std::fs::create_dir(&repo).unwrap();
        let git = Git::default();
        let run = |folder: &Path, args: &[&str]| git.run(folder, args).unwrap();
        run(&repo, &["init", "-b", "main"]);
        for (key, value) in [
            ("user.name", "Convoy Test"),
            ("user.email", "test@example.invalid"),
            ("commit.gpgSign", "false"),
        ] {
            run(&repo, &["config", key, value]);
        }
        run(&repo, &["commit", "--allow-empty", "-m", "initial"]);

        let storage = Storage::new(temp.path().join("data"));
        std::fs::create_dir_all(storage.root()).unwrap();
        let app = tauri::test::mock_app();
        app.manage(Workspace::at(storage.clone()));
        app.manage(Arc::new(Terminals::new()));
        app.manage(Arc::new(Chats::new()));
        app.manage(Repositories::default());
        app.manage(Previews::default());
        let workspace = app.state::<Workspace>();
        let directory = git
            .create_worktree(&repo, &storage.worktrees(), "convoy/work")
            .unwrap();
        let id = workspace
            .act(|core| {
                core.add_project(&repo)?;
                let project = core.state().projects[0].id.clone();
                core.add_session(NewSession::new(project, Agent::Claude, "Work"))?;
                let id = core.state().sessions[0].id.clone();
                worktree::record_create(core, &id, &directory, "convoy/work")?;
                Ok(id)
            })
            .unwrap();
        std::fs::write(directory.join("work.txt"), "work").unwrap();
        run(&directory, &["add", "-A"]);
        run(&directory, &["commit", "-m", "work"]);

        let folders = [directory.clone()];
        // Just used: nothing is due.
        sweep(app.handle());
        assert!(directory.exists());
        // While it starts, it cannot go, even when picked.
        let terminals = app.state::<Arc<Terminals>>();
        let starting = terminals.reserve(&id).unwrap();
        let report = clean(app.handle(), &folders, |_| Some(false));
        assert_eq!((report.removed, report.failed.len()), (0, 1));
        let removed = crate::commands::session::worktree_remove(
            id.clone(),
            app.state(),
            app.state(),
            app.state(),
            app.state(),
        );
        assert_eq!(removed, Err("This session is already starting.".into()));
        assert!(directory.exists());
        drop(starting);

        let report = clean(app.handle(), &folders, |_| Some(false));
        assert_eq!((report.removed, report.failed.len()), (1, 0));
        assert!(!directory.exists());

        assert_eq!(restore(app.handle(), &id), Ok(None));
        assert!(directory.join("work.txt").exists());
        // A second resume has nothing to do.
        assert_eq!(restore(app.handle(), &id), Ok(None));
        workspace
            .act(|core| {
                assert!(!core.session(&id)?.worktree_removed());
                Ok(())
            })
            .unwrap();
    }
}
