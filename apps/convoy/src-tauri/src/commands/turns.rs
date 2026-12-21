//! Turn checkpoints of a session's folder: listing them, the changes between
//! two of them, and going back to one. The rules are
//! `convoy_core::git::turns`; this only finds the folder and keeps the work
//! off the window's thread.

use convoy_core::git::turns::{Touched, Turn};
use convoy_core::Git;
use serde::Serialize;
use std::path::PathBuf;
use tauri::State;

use super::Workspace;

/// The folder a session works in, when it still has one.
pub fn folder_of(workspace: &Workspace, id: &str) -> Result<PathBuf, String> {
    workspace.act(|core| {
        let session = core.session(id)?.clone();
        convoy_core::worktree::directory_of(core, &session)
    })
}

/// Takes a checkpoint of a session's folder in the background. Failures are
/// silent: a checkpoint is a convenience, never a reason to stop a turn.
pub fn record_in_background(workspace: &Workspace, id: &str, label: &str) {
    let Ok(folder) = folder_of(workspace, id) else {
        return;
    };
    let id = id.to_string();
    let label = label.to_string();
    std::thread::spawn(move || {
        let _ = Git::default().record_turn(&folder, &id, &label);
    });
}

#[derive(Serialize)]
pub struct TurnRow {
    #[serde(flatten)]
    pub turn: Turn,
    /// Files changed since the checkpoint before it.
    pub files: usize,
}

#[derive(Serialize)]
pub struct TurnList {
    /// Whether the folder is in a Git repository at all.
    pub available: bool,
    pub turns: Vec<TurnRow>,
}

#[tauri::command]
pub async fn turns_list(id: String, workspace: State<'_, Workspace>) -> Result<TurnList, String> {
    let folder = folder_of(&workspace, &id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let git = Git::default();
        if git.top_level(&folder).is_none() {
            return Ok(TurnList {
                available: false,
                turns: Vec::new(),
            });
        }
        let turns = git.turns(&folder, &id).map_err(|e| e.to_string())?;
        let mut rows = Vec::with_capacity(turns.len());
        let mut previous: Option<u32> = None;
        for turn in turns {
            let files = previous
                .and_then(|from| git.turn_files(&folder, &id, from, Some(turn.number)).ok())
                .map(|list| list.len())
                .unwrap_or(0);
            previous = Some(turn.number);
            rows.push(TurnRow { turn, files });
        }
        rows.reverse();
        Ok(TurnList {
            available: true,
            turns: rows,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Takes a checkpoint now, by hand.
#[tauri::command]
pub async fn turn_record(
    id: String,
    label: Option<String>,
    workspace: State<'_, Workspace>,
) -> Result<Option<Turn>, String> {
    let folder = folder_of(&workspace, &id)?;
    tauri::async_runtime::spawn_blocking(move || {
        Git::default()
            .record_turn(&folder, &id, label.as_deref().unwrap_or("Checkpoint"))
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
pub struct TurnChanges {
    pub files: Vec<Touched>,
    pub patch: String,
}

/// What changed from checkpoint `from` to checkpoint `to`, or to the folder
/// as it is now when `to` is left out.
#[tauri::command]
pub async fn turn_diff(
    id: String,
    from: u32,
    to: Option<u32>,
    workspace: State<'_, Workspace>,
) -> Result<TurnChanges, String> {
    let folder = folder_of(&workspace, &id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let git = Git::default();
        let files = git
            .turn_files(&folder, &id, from, to)
            .map_err(|e| e.to_string())?;
        let patch = git
            .turn_diff(&folder, &id, from, to)
            .map_err(|e| e.to_string())?;
        Ok(TurnChanges { files, patch })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Puts the session's folder back as it was at a checkpoint. Refused while
/// the agent is in the middle of a turn: it would write over the restore.
#[tauri::command]
pub async fn turn_restore(
    id: String,
    number: u32,
    workspace: State<'_, Workspace>,
    reports: State<'_, crate::monitor::Reports>,
) -> Result<Option<Turn>, String> {
    if reports.is_working(&id) {
        return Err("The agent is in the middle of a turn. Wait for it to finish, or stop it, then go back.".into());
    }
    let folder = folder_of(&workspace, &id)?;
    let result = tauri::async_runtime::spawn_blocking(move || {
        Git::default()
            .restore_turn(&folder, &id, number)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?;
    result
}
