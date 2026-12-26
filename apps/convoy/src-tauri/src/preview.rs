//! The app a session works on, running so it can be looked at: `run` from
//! the repository's `convoy.json`, started in the session's folder with a
//! port of its own (convoy_core::preview). One per folder; it stops with
//! Convoy.

use crate::commands::Workspace;
use convoy_core::preview::{self, Log};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

struct Running {
    child: Child,
    port: u16,
    command: String,
    log: Arc<Mutex<Log>>,
}

/// The previews running, by folder.
#[derive(Default)]
pub struct Previews {
    running: Mutex<HashMap<PathBuf, Running>>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PreviewView {
    /// `run` from convoy.json, when there is one.
    pub command: Option<String>,
    pub running: bool,
    /// Exited by itself, with this code.
    pub exited: Option<i32>,
    pub port: Option<u16>,
    pub url: Option<String>,
    /// Something answers there, so the page can be opened.
    pub ready: bool,
    pub log: String,
}

fn folder(workspace: &Workspace, id: &str) -> Result<PathBuf, String> {
    crate::commands::turns::folder_of(workspace, id)
}

/// `run` from the folder's convoy.json, else the project's.
fn run_command(workspace: &Workspace, id: &str, folder: &Path) -> Result<Option<String>, String> {
    if let Some(command) = convoy_core::project_file::run_command(folder) {
        return Ok(Some(command));
    }
    let project = workspace.act(|core| {
        let session = core.session(id)?;
        Ok(core.project(&session.project_id)?.path.clone())
    })?;
    Ok(convoy_core::project_file::run_command(&project))
}

impl Previews {
    fn view(&self, folder: &Path, command: Option<String>) -> PreviewView {
        let mut running = self.running.lock().unwrap_or_else(|e| e.into_inner());
        let Some(entry) = running.get_mut(folder) else {
            return PreviewView {
                command,
                running: false,
                exited: None,
                port: None,
                url: None,
                ready: false,
                log: String::new(),
            };
        };
        let exited = entry
            .child
            .try_wait()
            .ok()
            .flatten()
            .map(|status| status.code().unwrap_or(1));
        let log = entry.log.lock().unwrap_or_else(|e| e.into_inner());
        let url = preview::printed_url(&log.lines)
            .unwrap_or_else(|| format!("http://localhost:{}/", entry.port));
        PreviewView {
            command: Some(entry.command.clone()),
            running: exited.is_none(),
            exited,
            port: Some(entry.port),
            ready: exited.is_none() && preview::answers(&url),
            url: Some(url),
            log: log.tail(200),
        }
    }

    /// Whether an app runs from this folder.
    pub fn serves(&self, folder: &Path) -> bool {
        self.view(folder, None).running
    }

    fn stop(&self, folder: &Path) {
        let entry = self
            .running
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(folder);
        if let Some(mut entry) = entry {
            kill_tree(&mut entry.child);
        }
    }

    /// Stops every preview: Convoy is quitting.
    pub fn stop_all(&self) {
        let all: Vec<PathBuf> = self
            .running
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .keys()
            .cloned()
            .collect();
        for folder in all {
            self.stop(&folder);
        }
    }
}

fn kill_tree(child: &mut Child) {
    #[cfg(unix)]
    unsafe {
        libc::killpg(child.id() as i32, libc::SIGTERM);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("taskkill")
            .args(["/PID", &child.id().to_string(), "/T", "/F"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(0x0800_0000)
            .status();
    }
    std::thread::sleep(std::time::Duration::from_millis(300));
    #[cfg(unix)]
    unsafe {
        libc::killpg(child.id() as i32, libc::SIGKILL);
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn follow<R: Runtime>(
    app: AppHandle<R>,
    stream: impl std::io::Read + Send + 'static,
    log: Arc<Mutex<Log>>,
    id: String,
) {
    std::thread::spawn(move || {
        let mut seen_url = false;
        for line in BufReader::new(stream).lines() {
            let Ok(line) = line else { break };
            let mut log = log.lock().unwrap_or_else(|e| e.into_inner());
            log.push(&line);
            // The window learns the address as soon as the app prints it.
            if !seen_url && preview::printed_url(&log.lines).is_some() {
                seen_url = true;
                let _ = app.emit("preview:changed", id.clone());
            }
        }
        let _ = app.emit("preview:changed", id);
    });
}

#[tauri::command]
pub fn preview_status(
    id: String,
    workspace: State<'_, Workspace>,
    previews: State<'_, Previews>,
) -> Result<PreviewView, String> {
    let folder = folder(&workspace, &id)?;
    let command = run_command(&workspace, &id, &folder)?;
    Ok(previews.view(&folder, command))
}

#[tauri::command]
pub fn preview_start(
    app: AppHandle,
    id: String,
    workspace: State<'_, Workspace>,
    previews: State<'_, Previews>,
) -> Result<PreviewView, String> {
    let folder = folder(&workspace, &id)?;
    let command = run_command(&workspace, &id, &folder)?.ok_or(
        "Add a \"run\" command to convoy.json first, such as \"npm run dev -- --port $CONVOY_PORT\".",
    )?;
    previews.stop(&folder);
    let taken: Vec<u16> = previews
        .running
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .values()
        .map(|entry| entry.port)
        .collect();
    let port = preview::port_for(&folder, &taken);
    let (program, arguments) = convoy_core::provider::launch::shell_command(command.clone());
    let mut process = Command::new(program);
    process
        .args(arguments)
        .current_dir(&folder)
        .env("CONVOY_PORT", port.to_string())
        .env("PORT", port.to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // Not Claude Code's or Convoy's own markers: the app is not an agent.
    for (key, _) in std::env::vars() {
        if key.starts_with("CLAUDE") || (key.starts_with("CONVOY_") && key != "CONVOY_PORT") {
            process.env_remove(key);
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        process.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        process.creation_flags(0x0800_0000);
    }
    let mut child = process
        .spawn()
        .map_err(|error| format!("Could not start {command}: {error}"))?;
    let log = Arc::new(Mutex::new(Log::default()));
    if let Some(out) = child.stdout.take() {
        follow(app.clone(), out, log.clone(), id.clone());
    }
    if let Some(err) = child.stderr.take() {
        follow(app.clone(), err, log.clone(), id.clone());
    }
    previews
        .running
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(
            folder.clone(),
            Running {
                child,
                port,
                command,
                log,
            },
        );
    Ok(previews.view(&folder, None))
}

#[tauri::command]
pub fn preview_stop(
    id: String,
    workspace: State<'_, Workspace>,
    previews: State<'_, Previews>,
) -> Result<(), String> {
    let folder = folder(&workspace, &id)?;
    previews.stop(&folder);
    Ok(())
}

/// Stops every preview as Convoy quits.
pub fn stop_all<R: Runtime>(app: &AppHandle<R>) {
    if let Some(previews) = app.try_state::<Previews>() {
        previews.stop_all();
    }
}
