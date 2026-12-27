//! Handing a session over to another agent (convoy_core::handoff): the old
//! one stops and is archived, the new one starts in the same folder with a
//! brief of what was done.

use super::turns::{folder_of, record_in_background};
use super::Workspace;
use crate::chat::Chats;
use crate::pty::Terminals;
use convoy_core::Git;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State};

/// The brief the new agent would get, for the person to read first.
#[tauri::command(async)]
pub fn handoff_preview(id: String, workspace: State<'_, Workspace>) -> Result<String, String> {
    brief(&workspace, &id)
}

fn brief(workspace: &Workspace, id: &str) -> Result<String, String> {
    let storage = workspace.storage.clone();
    let (session, events) = workspace.act(|core| {
        let session = core.session(id)?.clone();
        let events = convoy_core::chat::history::load(core, &storage, id).unwrap_or_default();
        Ok((session, events))
    })?;
    let changes = folder_of(workspace, id)
        .ok()
        .and_then(|folder| {
            Git::default()
                .run(&folder, &["status", "--short", "--untracked-files=normal"])
                .ok()
        })
        .unwrap_or_default();
    Ok(convoy_core::handoff::brief(
        &session,
        &events,
        &changes,
        convoy_core::handoff::BUDGET,
    ))
}

/// Stops the session, starts `agent` in its folder with the brief (and the
/// person's own words after it), and returns the new session's id.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn session_handoff(
    app: AppHandle,
    id: String,
    agent: String,
    model: Option<String>,
    note: Option<String>,
    workspace: State<'_, Workspace>,
    terminals: State<'_, Arc<Terminals>>,
    chats: State<'_, Arc<Chats>>,
) -> Result<String, String> {
    hand_over(
        &app, &workspace, &terminals, &chats, &id, &agent, model, note,
    )
}

/// The handover itself, for the window and for a supervisor.
#[allow(clippy::too_many_arguments)]
pub fn hand_over<R: tauri::Runtime>(
    app: &AppHandle<R>,
    workspace: &Workspace,
    terminals: &Arc<Terminals>,
    chats: &Arc<Chats>,
    id: &str,
    agent: &str,
    model: Option<String>,
    note: Option<String>,
) -> Result<String, String> {
    let id = id.to_string();
    let plan = workspace.act(|core| convoy_core::handoff::plan(core, &id, agent, model))?;
    let mut text = brief(workspace, &id)?;
    if let Some(note) = note
        .map(|note| note.trim().to_string())
        .filter(|note| !note.is_empty())
    {
        text.push_str(&format!("\nFrom the person, for you:\n{note}\n"));
    }
    // A checkpoint first, so the handover itself can be undone.
    record_in_background(workspace, &id, "Before handing over");
    terminals.stop(&id);
    chats.stop(&id);
    let created = workspace.act(|core| convoy_core::handoff::switch(core, &id, plan, text))?;
    let chat =
        workspace.act(|core| Ok(core.session(&created)?.shown_as(core.settings()) == "chat"))?;
    if chat {
        crate::chat::start_chat(app, &created, workspace, terminals, chats)?;
    } else {
        // The window takes the terminal to its own size when it shows it.
        let helpers = app.try_state::<crate::helpers::Helpers>();
        crate::commands::session::start_terminal(
            app,
            &created,
            160,
            48,
            workspace,
            terminals,
            chats,
            helpers.as_deref(),
        )?;
    }
    let _ = app.emit("session:changed", created.clone());
    Ok(created)
}
