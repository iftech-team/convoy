//! Convoy as an MCP server, so an agent outside it — Claude Code or Codex in
//! a terminal, any MCP client — can list projects and sessions, start a
//! session, write to one, add tasks and run the queue.
//!
//! `convoy --mcp` speaks MCP (JSON-RPC 2.0, one message per line) on stdin
//! and stdout and starts no window. Each tool call becomes a request file in
//! Convoy's data folder, the same way `convoy --session` reaches the running
//! app; the app answers it with what its own window would do. A request
//! carries the installation's secret, which only this user can read, and the
//! name the client gave: a client is answered only once the person allowed
//! it in Convoy's window.

use crate::helpers::{self, Response};
use crate::{ensure, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use uuid::Uuid;

pub const VERSION: u32 = 1;
const PROTOCOL: &str = "2025-06-18";
const TOKEN_FILE: &str = "mcp-token";
const MAX_REQUEST: u64 = 512 * 1024;

/// Where MCP calls pass through.
pub fn requests_dir(storage: &crate::Storage) -> PathBuf {
    storage.telemetry().join("mcp")
}

/// This installation's secret, made on first use, readable by this user
/// only.
pub fn token(storage: &crate::Storage) -> Result<String> {
    let path = storage.root().join(TOKEN_FILE);
    if let Ok(text) = std::fs::read_to_string(&path) {
        let text = text.trim().to_string();
        if text.len() >= 32 {
            return Ok(text);
        }
    }
    let value = helpers::new_token();
    std::fs::create_dir_all(storage.root())?;
    helpers::write_atomic(storage.root(), &path, value.as_bytes())?;
    Ok(value)
}

/// One tool call.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Call {
    pub version: u32,
    pub id: String,
    /// The name the client gave in `initialize`.
    pub client: String,
    pub token: String,
    pub at: u64,
    pub tool: String,
    #[serde(default)]
    pub args: Value,
}

pub fn write_call(dir: &Path, call: &Call) -> Result<PathBuf> {
    ensure!(crate::patterns::UUID.is_match(&call.id), "Invalid request.");
    let path = helpers::request_path(dir, &call.id);
    helpers::write_atomic(dir, &path, serde_json::to_string(call)?.as_bytes())?;
    Ok(path)
}

pub fn read_call(path: &Path) -> Result<Call> {
    let size = std::fs::metadata(path)?.len();
    ensure!(size <= MAX_REQUEST, "The request is too large.");
    let call: Call = serde_json::from_str(&std::fs::read_to_string(path)?)
        .map_err(|_| crate::ConvoyError::message("Malformed request."))?;
    ensure!(
        call.version == VERSION,
        "This request was written by another version of Convoy."
    );
    ensure!(crate::patterns::UUID.is_match(&call.id), "Invalid request.");
    Ok(call)
}

/// The tools, as `tools/list` gives them.
pub fn tools() -> Value {
    let object = |properties: Value, required: &[&str]| json!({"type": "object", "properties": properties, "required": required});
    let id = json!({"type": "string"});
    json!([
        {
            "name": "list_projects",
            "description": "The projects open in Convoy: id, title and folder.",
            "inputSchema": object(json!({}), &[]),
        },
        {
            "name": "list_sessions",
            "description": "Convoy's sessions (agents in a terminal or a chat), with whether each is running and what it is doing. Optionally of one project.",
            "inputSchema": object(json!({"project_id": id}), &[]),
        },
        {
            "name": "start_session",
            "description": "Creates a session in a project and starts its agent with a first message. Returns the session's id.",
            "inputSchema": object(json!({
                "project_id": id,
                "prompt": {"type": "string", "description": "The first message."},
                "title": {"type": "string"},
                "agent": {"type": "string", "description": "claude, codex or acp:<id>. The project's default when left out."},
                "model": {"type": "string"},
            }), &["project_id", "prompt"]),
        },
        {
            "name": "send_to_session",
            "description": "Sends a message to a running session, as if typed and submitted.",
            "inputSchema": object(json!({"session_id": id, "text": {"type": "string"}}), &["session_id", "text"]),
        },
        {
            "name": "session_output",
            "description": "The end of what a session printed, as plain text.",
            "inputSchema": object(json!({"session_id": id}), &["session_id"]),
        },
        {
            "name": "list_tasks",
            "description": "Tasks with their status, branch and pull request. Optionally of one project.",
            "inputSchema": object(json!({"project_id": id}), &[]),
        },
        {
            "name": "create_task",
            "description": "Adds a task to a project. With queue set, the project's queue is started so an agent picks it up.",
            "inputSchema": object(json!({
                "project_id": id,
                "title": {"type": "string"},
                "details": {"type": "string", "description": "What to do, with acceptance criteria."},
                "agent": {"type": "string", "description": "claude, codex or acp:<id>."},
                "queue": {"type": "boolean"},
            }), &["project_id", "title"]),
        },
        {
            "name": "start_queue",
            "description": "Starts a project's task queue: queued tasks run one after another, within its limits.",
            "inputSchema": object(json!({"project_id": id}), &["project_id"]),
        },
        {
            "name": "start_review",
            "description": "Starts a reviewer session on a builder session's work, with Convoy's review brief.",
            "inputSchema": object(json!({"session_id": id, "agent": {"type": "string"}}), &["session_id"]),
        },
        {
            "name": "preview",
            "description": "The app running for a session's folder, from `run` in convoy.json: its address, whether it runs, and the end of its output. With start set, starts or restarts it first.",
            "inputSchema": object(json!({"session_id": id, "start": {"type": "boolean"}}), &["session_id"]),
        },
        {
            "name": "pull_request",
            "description": "A task's pull request as it is now: checks, review threads, conflicts.",
            "inputSchema": object(json!({"task_id": id}), &["task_id"]),
        },
    ])
}

const INSTRUCTIONS: &str = "Convoy runs coding agents (Claude Code, Codex, ACP agents) in sessions and works through tasks. Use these tools to see what runs, start sessions, send them messages, add tasks and start the queue. The first call is refused until the person allows this client in Convoy's window.";

/// How a tool call reaches the app.
pub trait Forward {
    /// The tools it offers.
    fn tools(&self) -> Value {
        tools()
    }

    /// What a client is told of the server.
    fn instructions(&self) -> String {
        INSTRUCTIONS.into()
    }

    fn call(&self, client: &str, tool: &str, args: Value) -> std::result::Result<Value, String>;
}

/// The file transport: a request file, then its result, while the app's
/// heartbeat says it is there.
pub struct Files {
    pub dir: PathBuf,
    pub token: String,
    pub limit: Duration,
}

impl Forward for Files {
    fn call(&self, client: &str, tool: &str, args: Value) -> std::result::Result<Value, String> {
        if !helpers::alive(&self.dir, std::time::SystemTime::now()) {
            return Err("Convoy is not running. Open it, then try again.".into());
        }
        let call = Call {
            version: VERSION,
            id: Uuid::new_v4().to_string(),
            client: client.to_string(),
            token: self.token.clone(),
            at: helpers::now_ms(),
            tool: tool.to_string(),
            args,
        };
        write_call(&self.dir, &call).map_err(|e| e.to_string())?;
        let started = Instant::now();
        loop {
            if let Some(response) = helpers::take_result(&self.dir, &call.id) {
                return match response {
                    Response {
                        ok: true, value, ..
                    } => Ok(value),
                    Response { error, .. } => {
                        Err(error.unwrap_or_else(|| "Convoy refused.".into()))
                    }
                };
            }
            if started.elapsed() > self.limit {
                let _ = std::fs::remove_file(helpers::request_path(&self.dir, &call.id));
                return Err("Convoy did not answer in time.".into());
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

/// Answers one JSON-RPC message; `None` for a notification.
pub fn answer(message: &Value, client: &mut String, forward: &dyn Forward) -> Option<Value> {
    let id = message.get("id").cloned();
    let method = message
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let params = message.get("params").cloned().unwrap_or(Value::Null);
    let id = id?;
    let result = match method {
        "initialize" => {
            if let Some(name) = params.pointer("/clientInfo/name").and_then(Value::as_str) {
                *client = name.chars().take(80).collect();
            }
            let version = params
                .get("protocolVersion")
                .and_then(Value::as_str)
                .unwrap_or(PROTOCOL)
                .to_string();
            json!({
                "protocolVersion": version,
                "capabilities": {"tools": {"listChanged": false}},
                "serverInfo": {"name": "convoy", "version": env!("CARGO_PKG_VERSION")},
                "instructions": forward.instructions(),
            })
        }
        "ping" => json!({}),
        "tools/list" => json!({"tools": forward.tools()}),
        "tools/call" => {
            let name = params
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let args = params.get("arguments").cloned().unwrap_or(json!({}));
            let known = forward
                .tools()
                .as_array()
                .is_some_and(|list| list.iter().any(|tool| tool["name"] == name));
            if !known {
                return Some(
                    json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32602, "message": format!("Unknown tool: {name}")}}),
                );
            }
            match forward.call(client, name, args) {
                Ok(value) => {
                    let text = match &value {
                        Value::String(text) => text.clone(),
                        other => serde_json::to_string_pretty(other).unwrap_or_default(),
                    };
                    json!({"content": [{"type": "text", "text": text}], "isError": false})
                }
                Err(error) => {
                    json!({"content": [{"type": "text", "text": error}], "isError": true})
                }
            }
        }
        _ => {
            return Some(
                json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32601, "message": format!("Unknown method: {method}")}}),
            );
        }
    };
    Some(json!({"jsonrpc": "2.0", "id": id, "result": result}))
}

/// Serves MCP on these streams until the input ends.
pub fn serve(
    input: impl BufRead,
    mut output: impl Write,
    forward: &dyn Forward,
) -> std::io::Result<()> {
    let mut client = String::from("an MCP client");
    for line in input.lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let reply = match serde_json::from_str::<Value>(&line) {
            Ok(message) => answer(&message, &mut client, forward),
            Err(_) => Some(
                json!({"jsonrpc": "2.0", "id": null, "error": {"code": -32700, "message": "Parse error"}}),
            ),
        };
        if let Some(reply) = reply {
            writeln!(output, "{reply}")?;
            output.flush()?;
        }
    }
    Ok(())
}

/// `convoy --mcp`: serves on stdin and stdout against the default data
/// folder.
pub fn run_stdio() -> i32 {
    let storage = crate::Storage::default();
    let token = match token(&storage) {
        Ok(token) => token,
        Err(error) => {
            eprintln!("convoy --mcp: {error}");
            return 1;
        }
    };
    let forward = Files {
        dir: requests_dir(&storage),
        token,
        limit: Duration::from_secs(120),
    };
    let stdin = std::io::stdin();
    match serve(stdin.lock(), std::io::stdout().lock(), &forward) {
        Ok(()) => 0,
        Err(_) => 1,
    }
}

/// The approved clients, by name, in `mcp-clients.json`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Clients {
    pub allowed: Vec<String>,
    pub refused: Vec<String>,
    /// Asked and not answered yet.
    pub waiting: Vec<String>,
}

impl Clients {
    fn file(root: &Path) -> PathBuf {
        root.join("mcp-clients.json")
    }

    pub fn load(root: &Path) -> Clients {
        std::fs::read(Self::file(root))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    pub fn save(&self, root: &Path) -> Result<()> {
        helpers::write_atomic(
            root,
            &Self::file(root),
            serde_json::to_string_pretty(self)?.as_bytes(),
        )
    }

    /// Whether a call from `client` may run, and if not, what it is told.
    /// An unknown client is put in the waiting list for the window to ask.
    pub fn admit(&mut self, client: &str) -> std::result::Result<(), String> {
        if self.allowed.iter().any(|name| name == client) {
            return Ok(());
        }
        if self.refused.iter().any(|name| name == client) {
            return Err(format!(
                "The person refused {client} in Convoy. They can allow it again in Settings."
            ));
        }
        if !self.waiting.iter().any(|name| name == client) {
            self.waiting.push(client.to_string());
        }
        Err(format!(
            "Convoy asked the person to allow {client} in its window. Try again once they have."
        ))
    }

    pub fn decide(&mut self, client: &str, allow: bool) {
        self.waiting.retain(|name| name != client);
        self.allowed.retain(|name| name != client);
        self.refused.retain(|name| name != client);
        if allow {
            self.allowed.push(client.to_string());
        } else {
            self.refused.push(client.to_string());
        }
    }

    pub fn forget(&mut self, client: &str) {
        self.waiting.retain(|name| name != client);
        self.allowed.retain(|name| name != client);
        self.refused.retain(|name| name != client);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    struct Echo(Mutex<Vec<(String, String, Value)>>);

    impl Forward for Echo {
        fn call(
            &self,
            client: &str,
            tool: &str,
            args: Value,
        ) -> std::result::Result<Value, String> {
            self.0
                .lock()
                .unwrap()
                .push((client.into(), tool.into(), args.clone()));
            if tool == "start_queue" {
                return Err("No such project.".into());
            }
            Ok(json!({"tool": tool}))
        }
    }

    #[test]
    fn speaks_mcp_over_lines() {
        let input = [
            json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26", "clientInfo": {"name": "claude-code", "version": "2"}}}),
            json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
            json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}),
            json!({"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "list_projects", "arguments": {}}}),
            json!({"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "start_queue", "arguments": {"project_id": "x"}}}),
            json!({"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {"name": "rm_rf", "arguments": {}}}),
            json!({"jsonrpc": "2.0", "id": 6, "method": "resources/list"}),
        ]
        .iter()
        .map(|message| message.to_string())
        .collect::<Vec<_>>()
        .join("\n")
            + "\nnot json\n";
        let echo = Echo(Mutex::new(Vec::new()));
        let mut out = Vec::new();
        serve(input.as_bytes(), &mut out, &echo).unwrap();
        let replies: Vec<Value> = String::from_utf8(out)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(replies.len(), 7, "a notification gets no reply");
        assert_eq!(replies[0]["result"]["protocolVersion"], "2025-03-26");
        assert_eq!(replies[0]["result"]["serverInfo"]["name"], "convoy");
        assert!(replies[1]["result"]["tools"].as_array().unwrap().len() >= 8);
        assert_eq!(replies[2]["result"]["isError"], false);
        assert!(replies[2]["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("list_projects"));
        assert_eq!(replies[3]["result"]["isError"], true);
        assert_eq!(
            replies[3]["result"]["content"][0]["text"],
            "No such project."
        );
        assert_eq!(replies[4]["error"]["code"], -32602);
        assert_eq!(replies[5]["error"]["code"], -32601);
        assert_eq!(replies[6]["error"]["code"], -32700);
        let calls = echo.0.lock().unwrap();
        assert_eq!(calls[0].0, "claude-code");
        assert_eq!(calls.len(), 2);
    }

    #[test]
    fn a_client_waits_for_the_person() {
        let mut clients = Clients::default();
        assert!(clients.admit("codex").unwrap_err().contains("allow codex"));
        assert_eq!(clients.waiting, vec!["codex".to_string()]);
        clients.decide("codex", true);
        assert!(clients.admit("codex").is_ok());
        clients.decide("codex", false);
        assert!(clients.admit("codex").unwrap_err().contains("refused"));
        clients.forget("codex");
        assert!(clients.admit("codex").is_err());
        assert_eq!(clients.waiting.len(), 1);
    }

    #[test]
    fn calls_go_through_files_while_the_app_is_there() {
        let dir = tempfile::tempdir().unwrap();
        let files = Files {
            dir: dir.path().to_path_buf(),
            token: "t".into(),
            limit: Duration::from_secs(5),
        };
        assert!(files
            .call("c", "list_projects", json!({}))
            .unwrap_err()
            .contains("not running"));
        helpers::heartbeat(dir.path()).unwrap();
        // The app's side: answer the first request that shows up.
        let answering = dir.path().to_path_buf();
        let app = std::thread::spawn(move || loop {
            if let Some(path) = helpers::pending(&answering).into_iter().next() {
                let call = read_call(&path).unwrap();
                std::fs::remove_file(&path).unwrap();
                helpers::write_result(
                    &answering,
                    &call.id,
                    &Response::value(json!({"client": call.client, "tool": call.tool})),
                )
                .unwrap();
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        });
        let value = files.call("codex", "list_tasks", json!({})).unwrap();
        app.join().unwrap();
        assert_eq!(value, json!({"client": "codex", "tool": "list_tasks"}));
    }

    #[test]
    fn the_token_is_kept_and_private() {
        let dir = tempfile::tempdir().unwrap();
        let storage = crate::Storage::new(dir.path().to_path_buf());
        let first = token(&storage).unwrap();
        assert_eq!(token(&storage).unwrap(), first);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(dir.path().join(TOKEN_FILE))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }
}
