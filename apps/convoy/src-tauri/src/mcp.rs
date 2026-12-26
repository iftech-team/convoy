//! The app's side of `convoy --mcp` (see `convoy_core::mcp`): it answers the
//! calls an outside agent makes, with what the window's own commands do.
//! A client is answered only once the person allowed it in the window.

use crate::commands::Workspace;
use convoy_core::helpers::{self, Response};
use convoy_core::mcp::{self, Call, Clients};
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, Runtime};

const POLL: Duration = Duration::from_millis(250);

/// Starts the thread that answers calls. It runs until the app exits.
pub fn start_poller<R: Runtime>(app: AppHandle<R>) {
    std::thread::Builder::new()
        .name("convoy-mcp".into())
        .spawn(move || {
            let mut turns: u64 = 0;
            loop {
                poll_once(&app, turns % 240 == 0);
                turns = turns.wrapping_add(1);
                std::thread::sleep(POLL);
            }
        })
        .ok();
}

fn poll_once<R: Runtime>(app: &AppHandle<R>, tidy: bool) {
    let Some(workspace) = app.try_state::<Workspace>() else {
        return;
    };
    let dir = mcp::requests_dir(&workspace.storage);
    let _ = helpers::heartbeat(&dir);
    if tidy {
        helpers::cleanup(&dir, std::time::SystemTime::now());
    }
    let pending = helpers::pending(&dir);
    if pending.is_empty() {
        return;
    }
    let Ok(token) = mcp::token(&workspace.storage) else {
        return;
    };
    let root = workspace.storage.root().to_path_buf();
    for path in pending {
        let stem = path
            .file_name()
            .and_then(|name| name.to_str())
            .and_then(|name| name.strip_suffix(".json"))
            .unwrap_or_default()
            .to_string();
        let call = mcp::read_call(&path);
        let _ = std::fs::remove_file(&path);
        let response = match call {
            Ok(call) if call.id != stem => Response::error("Invalid request."),
            Ok(call) if !helpers::tokens_match(&token, &call.token) => {
                Response::error("Not allowed.")
            }
            Ok(call) if helpers::now_ms().saturating_sub(call.at) > helpers::STALE_MS => {
                Response::error("The request expired.")
            }
            Ok(call) => admit_and_answer(app, &root, call),
            Err(error) => Response::error(error.to_string()),
        };
        let _ = helpers::write_result(&dir, &stem, &response);
    }
}

fn admit_and_answer<R: Runtime>(app: &AppHandle<R>, root: &Path, call: Call) -> Response {
    let mut clients = Clients::load(root);
    let before = clients.waiting.len();
    if let Err(message) = clients.admit(&call.client) {
        if clients.waiting.len() != before {
            let _ = clients.save(root);
        }
        if clients.waiting.contains(&call.client) {
            let _ = app.emit("mcp:ask", call.client.clone());
        }
        return Response::error(message);
    }
    // Calls may wait on Git or an agent; they run apart from the poller.
    let app = app.clone();
    let answer = std::thread::spawn(move || {
        tauri::async_runtime::block_on(answer(&app, &call.tool, call.args))
    })
    .join()
    .unwrap_or_else(|_| Err("Convoy failed to answer.".into()));
    match answer {
        Ok(value) => Response::value(value),
        Err(error) => Response::error(error),
    }
}

/// The agent a project starts with when none is named.
pub(crate) fn default_agent(workspace: &Workspace, project_id: &str) -> Result<String, String> {
    workspace.act(|core| {
        let project = core.project(project_id)?;
        Ok(match (&project.default_agent, &project.default_acp_agent) {
            (Some(convoy_core::model::Agent::Acp), Some(acp)) => format!("acp:{acp}"),
            (Some(agent), _) => agent.as_str().to_string(),
            (None, _) => core.settings().default_agent.as_str().to_string(),
        })
    })
}

fn text(args: &Value, key: &str) -> Option<String> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn need(args: &Value, key: &str) -> Result<String, String> {
    text(args, key).ok_or_else(|| format!("{key} is required."))
}

async fn answer<R: Runtime>(app: &AppHandle<R>, tool: &str, args: Value) -> Result<Value, String> {
    let call = |cmd: &str, args: Value| crate::remote::dispatch(app, cmd.to_string(), args);
    match tool {
        "list_projects" => {
            let view = call("workspace_read", json!({})).await?;
            Ok(json!(view["projects"]
                .as_array()
                .unwrap_or(&Vec::new())
                .iter()
                .map(|project| json!({"id": project["id"], "title": project["title"], "path": project["path"]}))
                .collect::<Vec<_>>()))
        }
        "list_sessions" => {
            let view = call("workspace_read", json!({})).await?;
            let running: Vec<Value> = view["running"].as_array().cloned().unwrap_or_default();
            let project = text(&args, "project_id");
            Ok(json!(view["sessions"]
                .as_array()
                .unwrap_or(&Vec::new())
                .iter()
                .filter(|session| project
                    .as_deref()
                    .is_none_or(|id| session["project_id"] == id))
                .map(|session| json!({
                    "id": session["id"],
                    "project_id": session["project_id"],
                    "title": session["title"],
                    "agent": session["agent"],
                    "running": running.contains(&session["id"]),
                    "branch": session["branch"],
                    "folder": session["working_directory"],
                    "task_id": session["task_id"],
                }))
                .collect::<Vec<_>>()))
        }
        "start_session" => {
            let project_id = need(&args, "project_id")?;
            let prompt = need(&args, "prompt")?;
            let agent = match text(&args, "agent") {
                Some(agent) => agent,
                None => {
                    let workspace = app.state::<Workspace>();
                    default_agent(&workspace, &project_id)?
                }
            };
            let title =
                text(&args, "title").unwrap_or_else(|| convoy_core::helpers::title_from(&prompt));
            let id = call(
                "session_create",
                json!({
                    "projectId": project_id, "agent": agent, "title": title, "prompt": prompt,
                    "model": text(&args, "model").unwrap_or_default(), "view": "chat",
                }),
            )
            .await?;
            let id = id
                .as_str()
                .ok_or("Convoy did not create the session.")?
                .to_string();
            let workspace = app.state::<Workspace>();
            let terminals = app.state::<Arc<crate::pty::Terminals>>();
            let chats = app.state::<Arc<crate::chat::Chats>>();
            crate::chat::start_chat(app, &id, &workspace, &terminals, &chats)?;
            let _ = app.emit("session:changed", id.clone());
            Ok(json!({"id": id}))
        }
        "send_to_session" => {
            let id = need(&args, "session_id")?;
            let body = need(&args, "text")?;
            let chats = app.state::<Arc<crate::chat::Chats>>();
            if chats.running(&id) {
                call("chat_send", json!({"id": id, "text": body})).await?;
            } else {
                // A terminal agent: pasted as one block, then submitted.
                let terminals = app.state::<Arc<crate::pty::Terminals>>();
                terminals
                    .write(&id, &format!("\x1b[200~{body}\x1b[201~"))
                    .map_err(|_| "That session is not running.".to_string())?;
                std::thread::sleep(Duration::from_millis(150));
                terminals.write(&id, "\r")?;
            }
            Ok(json!("Sent."))
        }
        "session_output" => call("session_output", json!({"id": need(&args, "session_id")?})).await,
        "list_tasks" => {
            let tasks = call("tasks_all", json!({})).await?;
            let project = text(&args, "project_id");
            Ok(json!(tasks
                .as_array()
                .unwrap_or(&Vec::new())
                .iter()
                .filter(|task| project.as_deref().is_none_or(|id| task["project_id"] == id))
                .map(|task| json!({
                    "id": task["id"], "project_id": task["project_id"], "title": task["title"],
                    "status": task["status"], "agent": task["agent"], "session_id": task["session_id"],
                    "pull_request": task["pr_url"], "error": task["last_error"],
                }))
                .collect::<Vec<_>>()))
        }
        "create_task" => {
            let project_id = need(&args, "project_id")?;
            let agent = match text(&args, "agent") {
                Some(agent) => agent,
                None => {
                    let workspace = app.state::<Workspace>();
                    default_agent(&workspace, &project_id)?
                }
            };
            let id = call(
                "task_save",
                json!({"input": {
                    "project_id": project_id, "title": need(&args, "title")?,
                    "details": text(&args, "details").unwrap_or_default(), "findings": "",
                    "agent": agent, "mode": "none", "auto_review": true,
                }}),
            )
            .await?;
            if args.get("queue").and_then(Value::as_bool) == Some(true) {
                call("remote_queue_start", json!({"projectId": project_id})).await?;
            }
            Ok(json!({"id": id}))
        }
        "start_queue" => {
            call(
                "remote_queue_start",
                json!({"projectId": need(&args, "project_id")?}),
            )
            .await?;
            Ok(json!("The queue is running."))
        }
        "start_review" => {
            let id = need(&args, "session_id")?;
            let prompt = call("review_brief", json!({"id": id})).await?;
            let review = call(
                "review_create",
                json!({"id": id, "prompt": prompt, "agent": text(&args, "agent")}),
            )
            .await?;
            let review = review.as_str().unwrap_or_default().to_string();
            let workspace = app.state::<Workspace>();
            let terminals = app.state::<Arc<crate::pty::Terminals>>();
            let chats = app.state::<Arc<crate::chat::Chats>>();
            crate::chat::start_chat(app, &review, &workspace, &terminals, &chats)?;
            let _ = app.emit("session:changed", review.clone());
            Ok(json!({"id": review}))
        }
        "preview" => {
            let id = need(&args, "session_id")?;
            if args.get("start").and_then(Value::as_bool) == Some(true) {
                call("preview_start", json!({"id": id})).await?;
                // A moment for the app to print where it listens.
                std::thread::sleep(Duration::from_secs(3));
            }
            call("preview_status", json!({"id": id})).await
        }
        "pull_request" => {
            call(
                "pr_show",
                json!({"owner": "task", "id": need(&args, "task_id")?, "refresh": true}),
            )
            .await
        }
        _ => Err(format!("Unknown tool: {tool}")),
    }
}

// ----------------------------------------------------------- the window ---

/// What the window shows: the clients, and how to connect one.
#[tauri::command]
pub fn mcp_status(workspace: tauri::State<'_, Workspace>) -> Result<Value, String> {
    let clients = Clients::load(workspace.storage.root());
    let program = std::env::current_exe()
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_else(|_| "convoy".into());
    Ok(json!({"clients": clients, "program": program}))
}

/// Allows or refuses a client.
#[tauri::command]
pub fn mcp_decide(
    client: String,
    allow: bool,
    workspace: tauri::State<'_, Workspace>,
) -> Result<(), String> {
    let root = workspace.storage.root();
    let mut clients = Clients::load(root);
    clients.decide(&client, allow);
    clients.save(root).map_err(|error| error.to_string())
}

/// Forgets a client: its next call asks again.
#[tauri::command]
pub fn mcp_forget(client: String, workspace: tauri::State<'_, Workspace>) -> Result<(), String> {
    let root = workspace.storage.root();
    let mut clients = Clients::load(root);
    clients.forget(&client);
    clients.save(root).map_err(|error| error.to_string())
}
